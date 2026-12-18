/**
 * Unified Browser Virtual File System (VFS) for MangaNest Web.
 *
 * Mount roots:
 *   - `local:/<MountName>/...`  FileSystemDirectoryHandle (persisted in IndexedDB) or webkitdirectory File map
 *   - `drop:/<BookOrFileName>`  Dragged-and-dropped local files / archives / videos
 *   - `webdav:/<MountName>/...` Remote WebDAV / Alist directories
 *
 * Implements exact Rust-compatible Manga Library & Anime Library scanning,
 * on-demand ZIP/CBZ page reading, off-thread thumbnail caching, and directory browsing.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var IMG_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp)$/i;
  var ARCH_RE = /\.(?:zip|cbz|rar|cbr|pdf)$/i;
  var UNSUP_ARCH_RE = /\.(?:7z|cb7|tar|tgz|tar\.gz|lzh|arj)$/i;
  var VID_RE = /\.(?:mp4|mkv|webm|mov|m4v|avi|ts|flv)$/i;
  var SUB_RE = /\.(?:ass|ssa|srt|vtt)$/i;
  var SKIP_DIRS = new Set([
    '.git', '.svn', '.cloudpack', '__pycache__', 'node_modules',
    '_internal', '$recycle.bin', 'system volume information', '.idea', '.vscode',
  ]);
  var ANIME_RULES_VER = 3;
  var ANIME_SKIP_DIRS = new Set([
    'windows', 'program files', 'program files (x86)', 'programdata',
    '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
    'appdata', 'node_modules', '__pycache__', '_internal',
    'steamlibrary', 'steamapps', 'wallpaper_engine', 'wallpaper engine',
    '微信资料', 'wechat files', 'wechat', 'qq文件', 'tencent files',
    '照片', '录像', 'camera', 'dcim', '剪映视频', '图吧工具箱',
    'cache', 'temp', 'tmp', 'thumbnails', 'previews',
  ]);
  var ANIME_SKIP_PREFIXES = [
    'btengine_e2e', 'mh-anisvc', 'mhscan_', 'engp_',
  ];

  function shouldSkipDir(name) {
    var n = String(name || '').trim();
    if (!n || n.charAt(0) === '.') return true;
    return SKIP_DIRS.has(n.toLowerCase());
  }

  function shouldSkipAnimeDir(name) {
    var n = String(name || '').trim();
    if (!n || n.charAt(0) === '.') return true;
    var low = n.toLowerCase();
    if (ANIME_SKIP_DIRS.has(low)) return true;
    for (var i = 0; i < ANIME_SKIP_PREFIXES.length; i += 1) {
      if (low.indexOf(ANIME_SKIP_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  function natCmp(a, b) {
    return MHWEB.util.naturalCompare(a, b);
  }

  function stripExt(name) {
    var s = String(name || '');
    var i = s.lastIndexOf('.');
    return i > 0 ? s.slice(0, i) : s;
  }

  function extOf(name) {
    var s = String(name || '');
    var i = s.lastIndexOf('.');
    return i >= 0 ? s.slice(i).toLowerCase() : '';
  }

  function joinVPath(base, seg) {
    return String(base || '').replace(/\/+$/, '') + '/' + String(seg || '').replace(/^\/+/, '');
  }

  function parseEpisode(filename) {
    var stem = stripExt(filename);
    var m = stem.match(/S(\d{1,2})[\s._-]*E(\d{1,3})/i);
    if (m) return { s: Number(m[1]), e: Number(m[2]) };
    m = stem.match(/第\s*(\d{1,3})\s*[话話集回]/);
    if (m) return { s: 0, e: Number(m[1]) };
    m = stem.match(/(?:^|[\s._\-\[\(])(?:EP|E)\s*\.?\s*(\d{1,3})\b/i);
    if (m) return { s: 0, e: Number(m[1]) };
    m = stem.match(/[\[\-\s_](\d{1,3})(?:v\d)?(?:[\]\s_\-\.]|$)/);
    if (m) {
      var n = Number(m[1]);
      if (n > 0 && n <= 300 && n !== 480 && n !== 720 && n !== 1080 && n !== 2160) {
        return { s: 0, e: n };
      }
    }
    return { s: 0, e: 0 };
  }

  function extractBgmId(name) {
    var m = String(name || '').match(/\[bgm-(\d+)\]/i);
    return m ? Number(m[1]) : 0;
  }

  function stripBgmTag(name) {
    return String(name || '').replace(/\s*\[bgm-\d+\]\s*$/i, '').trim();
  }

  function VFS() {
    this.localHandles = new Map();     // mountPath ('local:/Name') -> FileSystemDirectoryHandle
    this.fallbackTrees = new Map();    // mountPath ('local:/Name') -> Map(relPath -> File)
    this.dropFiles = new Map();        // vpath ('drop:/...') -> File
    this.webdavClients = new Map();    // mountPath ('webdav:/Name') -> { cfg, client }
    this.booksById = new Map();        // bookId -> Book record + internal locator
    this.booksByPath = new Map();      // normPath -> Book record
    this.bookLocators = new Map();     // normPath -> { kind, handle?, file?, files?, webdav?, relPath?, zipRange? }
    this.zipCache = new Map();         // normPath -> Promise<ZipStreamReader>
    this.pdfCache = new Map();         // normPath -> Promise<PDFDocumentProxy>
    this.rarCache = new Map();         // normPath -> Promise<{ listImages, extractBlob }>
    this.animeIndex = { files: [], series: [], ts: 0, at: '' };
    this.needsPermRoots = new Set();
    this.thumbQueue = new MHWEB.ThumbQueue({ concurrency: 2, maxWidth: 360, quality: 0.80 });
    this.coverPool = new MHWEB.ImagePool(600);
    this.pagePool = new MHWEB.ImagePool(32);
    this.dropVer = 0;
    this.pendingDrop = null;
    this.readyPromise = null;
    /* 漫画根目录扫描进度（网页版扫描跑在页面里，底栏靠它显示阶段/计数并支持停止）。 */
    this.scanState = { running: false, cancelled: false, phase: '', dirs: 0, books: 0, current: '', startedAt: 0, finishedAt: 0 };
    this.scanCancel = false;
  }

  /* VFS 挂载 / 权限 / 目录选择 / 文件解析与 ZIP 缓存 已拆到 vfs-mounts.js，经共享上下文 C 挂回。 */
  var C = { MHWEB: MHWEB, VFS: VFS, ANIME_RULES_VER: ANIME_RULES_VER };
  Object.assign(C, window.MHVFS_MOUNTS(C));


  /* VFS 压缩包/PDF 读取、目录列举与书页封面读取 已拆到 vfs-archive.js，经共享上下文 C 挂回。 */
  var C = { MHWEB: MHWEB, VFS: VFS, ARCH_RE: ARCH_RE, VID_RE: VID_RE, extOf: extOf, joinVPath: joinVPath,
            natCmp: natCmp, shouldSkipDir: shouldSkipDir };
  Object.assign(C, window.MHVFS_ARCHIVE(C));


  /* 漫画根目录扫描与书目索引 已拆到 vfs-scan-manga.js，经共享上下文 C 挂回。 */
  var C = { VFS: VFS, MHWEB: MHWEB, stripExt: stripExt, extOf: extOf, shouldSkipDir: shouldSkipDir, IMG_RE: IMG_RE,
      ARCH_RE: ARCH_RE, UNSUP_ARCH_RE: UNSUP_ARCH_RE, joinVPath: joinVPath, natCmp: natCmp };
  Object.assign(C, window.MHVFS_SCAN_MANGA(C));


  /* 动画根目录扫描、剧集分组与字幕旁路读取 已拆到 vfs-scan-anime.js，经共享上下文 C 挂回。 */
  var C = { VFS: VFS, MHWEB: MHWEB, SUB_RE: SUB_RE, shouldSkipAnimeDir: shouldSkipAnimeDir, VID_RE: VID_RE,
      joinVPath: joinVPath, parseEpisode: parseEpisode, stripBgmTag: stripBgmTag, extractBgmId: extractBgmId,
      natCmp: natCmp, ANIME_RULES_VER: ANIME_RULES_VER };
  Object.assign(C, window.MHVFS_SCAN_ANIME(C));


  MHWEB.vfs = new VFS();
})(typeof globalThis !== 'undefined' ? globalThis : window);
