/* ============================================================================
 图标（.28 · 类扁平化线性图标）
   ----------------------------------------------------------------------------
   「右边的图标太垃圾，我要类扁平化设计」+ 截图里那排
   「📖 阅读 / 打开阅读页 / 打开本地文件夹 / 复制链接」全是 emoji。
   为什么不用 emoji：
     · emoji 是彩色位图（Segoe UI Emoji 里还带立体高光和渐变），跟这套扁平 UI 不是一路；
     · 每个系统的 emoji 长得都不一样，字重也对不齐，混在 1.6px 描边的界面里像贴纸；
     · 颜色不跟 currentColor 走 —— 悬停变蓝、禁用变灰全都做不到。
   所以这里统一成一枚 24×24 的线性图标：stroke 1.6、圆头圆角、颜色吃 currentColor，
   尺寸由调用方传（默认 16）。只写路径，不带任何 fill。
   ============================================================================ */
'use strict';

var ICON = (function () {
  /* 每项是 <path d> 的数组（个别用 <circle> 写在 CIRC 里） */
  var P = {
    /* 播放（剧集行 / 播放器共用）：**圆角三角**。
       「这个三角形不够设计感也不够圆润，还是按照左边做的
       居中你难道不知道视觉上偏移了吗」——
         · 旧路径在 16 格里的包围盒中心是 9.85（偏右 1.85），47px 卡片上实测
           偏右 3px，肉眼就是歪的；
         · 新路径按**面积重心**对 12 对齐（重心 11.47，包围盒中心 13.6），
           和 Material 的 play_arrow 同一套视觉口径，实测只偏 1px；
         · 圆角用二次贝塞尔切在边上（半径 3.2/24），比 stroke-linejoin 的
           小圆角明显更圆润。
       调用方只负责尺寸/描边：14px 时描边给到 2.4（24 格里 1.6 会太细）。 */
    play: ['M7.2 8L7.2 16Q7.2 19.2 9.99 17.63L17.21 13.57Q20 12 17.21 10.43L9.99 6.37Q7.2 4.8 7.2 8Z'],
    /* 内置阅读器：与左栏「漫画库」那枚书同一个造型，一眼能对上 */
    read: ['M4.2 6c2.6-1.4 5.3-1.4 7.8.6 2.5-2 5.2-2 7.8-.6v12.2c-2.6-1.2-5.3-1.2-7.8.7-2.5-1.9-5.2-1.9-7.8-.7z',
           'M12 6.6v12.3'],
    /* 打开阅读页（外链） */
    link: ['M14 4h6v6', 'M20 4l-8.4 8.4',
           'M18.2 13.6v5.3a1.7 1.7 0 0 1-1.7 1.7H5.9a1.7 1.7 0 0 1-1.7-1.7V8.3a1.7 1.7 0 0 1 1.7-1.7h5.3'],
    /* 本地文件夹 */
    folder: ['M3.6 18.6V6.2a1.6 1.6 0 0 1 1.6-1.6h4.1l2 2.4h7.5a1.6 1.6 0 0 1 1.6 1.6v10a1.6 1.6 0 0 1-1.6 1.6H5.2a1.6 1.6 0 0 1-1.6-1.6z'],
    /* 复制 */
    copy: ['M9.2 9.2h10.2v10.2H9.2z', 'M14.8 5.4H5.2A1.4 1.4 0 0 0 3.8 6.8v9.4'],
    /* 取回 / 下载 */
    download: ['M12 4.4v9.8', 'M8.4 10.6l3.6 3.6 3.6-3.6',
               'M4.6 17.4v1.2a1.8 1.8 0 0 0 1.8 1.8h11.2a1.8 1.8 0 0 0 1.8-1.8v-1.2'],
    /* 上传 / 加入队列（箭头朝上） */
    upload: ['M12 19.6V9.8', 'M8.4 13.4L12 9.8l3.6 3.6',
             'M4.6 6.6V5.4a1.8 1.8 0 0 1 1.8-1.8h11.2a1.8 1.8 0 0 1 1.8 1.8v1.2'],
    /* 加入队列：列表 + 加号 */
    queue: ['M4 7h9', 'M4 12h9', 'M4 17h6', 'M17.5 13.5v6', 'M14.5 16.5h6'],
    /* 更多 */
    more: ['M6 12h.01', 'M12 12h.01', 'M18 12h.01'],
    /* 删除 */
    trash: ['M4.8 7h14.4', 'M9.6 4.6h4.8',
            'M6.6 7l.9 12.1a1.6 1.6 0 0 0 1.6 1.5h5.8a1.6 1.6 0 0 0 1.6-1.5L17.4 7',
            'M10.2 10.6v6.3', 'M13.8 10.6v6.3'],
    /* 复制路径（带下划线的小路径？用「复制」即可，这里留个别名） */
    copyPath: ['M9.2 9.2h10.2v10.2H9.2z', 'M14.8 5.4H5.2A1.4 1.4 0 0 0 3.8 6.8v9.4'],
 /* 详情 / 属性：一个圈 + 一个 i */
    info: ['M12 3.6a8.4 8.4 0 1 0 0 16.8 8.4 8.4 0 0 0 0-16.8z',
           'M12 11.2v5.2', 'M12 7.9h.01'],
    /* 查看（打开这一部的剧集与信息）：一只眼睛，和「详情」的 i 区分开 */
    eye: ['M2.8 12C5.4 7.6 8.5 5.6 12 5.6s6.6 2 9.2 6.4c-2.6 4.4-5.7 6.4-9.2 6.4S5.4 16.4 2.8 12Z',
          'M12 9.4a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 1 1 0-5.2'],
    /* 重新扫描：一圈回环 + 箭头 */
    refresh: ['M20 12a8 8 0 1 1-2.34-5.66', 'M20 4.6V8.2h-3.6'],
    /* 观看历史：表盘 + 指针 */
    clock: ['M12 4.2a7.8 7.8 0 1 0 0 15.6 7.8 7.8 0 0 0 0-15.6z',
            'M12 8.4V12l2.6 1.6'],
    /* 筛选：漏斗 */
    funnel: ['M4.4 5.6h15.2l-5.8 6.4v6.2l-3.6 1.8v-8z'],
 /* 移出合集：一摞书里抽走一本，箭头往外 */
    setout: ['M4.6 7.4h8.2v9.2H4.6z', 'M7.6 12h5.4',
             'M13.4 9.4 15.8 12l-2.4 2.6'],
    /* 去上传页 */
    gen: ['M12 4.4v11', 'M7.6 11.4L12 15.8l4.4-4.4', 'M4.6 19.4h14.8'],
    /* 对勾 */
    check: ['M5 12.8l4.4 4.4L19 7.6'],
    /* 重命名（笔） */
    edit: ['M15.6 4.6l3.8 3.8', 'M4.4 19.6l1-4.6L16 4.4a1.9 1.9 0 0 1 2.7 0l.9.9a1.9 1.9 0 0 1 0 2.7L8.9 18.6z'],
    /* 常驻 / 钉住 */
    pin: ['M9.4 4.6h5.2', 'M10.4 4.6v5.1L7.6 13h8.8l-2.8-3.3V4.6', 'M12 13v6.4'],
    /* 搬到别的分类（文件夹 + 箭头） */
    move: ['M3.4 18.4V6.2a1.5 1.5 0 0 1 1.5-1.5h3.9l1.9 2.3h7.4a1.5 1.5 0 0 1 1.5 1.5v9.9a1.5 1.5 0 0 1-1.5 1.5H4.9a1.5 1.5 0 0 1-1.5-1.5z',
           'M8.2 12.4h6.6', 'M12.6 10.2l2.2 2.2-2.2 2.2'],
    /* 库根（不分类） */
    root: ['M4 20V9.6L12 4l8 5.6V20', 'M9.4 20v-5.8h5.2V20'],
    /* 新建 */
    plus: ['M12 5.4v13.2', 'M5.4 12h13.2'],
    /* 关闭全软件统一用这一枚 —— 阅读器右上角那款细描边 X。
       以前各处混着「关闭」文字、×、✕ 字符，深浅底色下粗细还不一样。 */
    close: ['M6.6 6.6l10.8 10.8', 'M17.4 6.6L6.6 17.4'],
    /* 返回：只有这一枚向左的箭头（「返回则只有一个……
       符合风格的向左的方向键」）。别再写字、别再配「‹」字符。 */
    back: ['M19.4 12H5', 'M11.2 5.8 5 12l6.2 6.2'],
    /* 回车 / 搜索搜索框右端那枚「按回车就搜」的折回箭头，
       和 back 同一套转角，只是从右边折回来 —— 一眼能认成回车键。 */
    enter: ['M20 4.6v6.2a3.4 3.4 0 0 1-3.4 3.4H4.4', 'M9 9.4l-4.8 4.8L9 19'],
    /* 个性化（栏外观）：两条带滑块的轨道，和播放器顶栏那颗 chip 同一造型 */
    sliders: ['M3.8 7.6h3.4', 'M13.4 7.6h6.8', 'M3.8 16.4h6.8', 'M16.8 16.4h3.4'],
    /* 画质增强：闪电（和播放器顶栏「增强」同一造型） */
    spark: ['M13.6 3.2 6.2 12.7h4.7l-.7 8.1 7.6-9.9h-4.8z'],
    /* 选集：列表 */
    list: ['M4.2 6.6h15.6', 'M4.2 12h15.6', 'M4.2 17.4h9.8'],
    /* 字幕轨：一块字幕条 */
    subs: ['M3.6 5.6h16.8v12.8H3.6z', 'M7 14.4h4.2', 'M13.4 14.4h3.6'],
    /* 音轨：音符 */
    audio: ['M9.2 17.4V6.6l9.4-1.8v10.8'],
    /* 视图四档
       一格 / 四格 / 九宫格 / 列表 —— 形状本身就是档位，不靠文字也能认出。
        定的规矩：这类界面图标一律走这里，不许 emoji、不许手画方块。 */
    viewxl: ['M4.8 4.8h14.4v14.4H4.8z'],
    viewmd: ['M4.8 4.8h6.2v6.2H4.8z', 'M13 4.8h6.2v6.2H13z',
             'M4.8 13h6.2v6.2H4.8z', 'M13 13h6.2v6.2H13z'],
    viewsm: ['M4 4h4v4H4z', 'M10 4h4v4h-4z', 'M16 4h4v4h-4z',
             'M4 10h4v4H4z', 'M10 10h4v4h-4z', 'M16 10h4v4h-4z',
             'M4 16h4v4H4z', 'M10 16h4v4h-4z', 'M16 16h4v4h-4z'],
    viewds: ['M3.4 5h2.2v2.2H3.4z', 'M3.4 10.9h2.2v2.2H3.4z', 'M3.4 16.8h2.2v2.2H3.4z',
             'M8.4 6.1h11.2', 'M8.4 12h11.2', 'M8.4 17.9h11.2'],
    /* 收藏：五角星描边 */
    star: ['M12 3.4l2.72 5.51 6.08.89-4.4 4.28 1.04 6.05L12 17.27l-5.44 2.86 1.04-6.05-4.4-4.28 6.08-.89z'],
    /* 排序：上下双向箭头 */
    sort: ['M8 4.8v14.4', 'M4.6 8.2L8 4.8l3.4 3.4', 'M16 19.2V4.8', 'M12.6 15.8L16 19.2l3.4-3.4'],
    /* 分享：外链箭头出框 */
    share: ['M14.2 4.2h5.6v5.6', 'M19.8 4.2l-8.4 8.4',
            'M10.6 6.4H6.2a1.8 1.8 0 0 0-1.8 1.8v9.6a1.8 1.8 0 0 0 1.8 1.8h9.6a1.8 1.8 0 0 0 1.8-1.8v-4.4'],
    /* 锁定：挂锁轮廓 + 锁孔 */
    lock: ['M6.4 10.4h11.2a1.6 1.6 0 0 1 1.6 1.6v6.4a1.6 1.6 0 0 1-1.6 1.6H6.4a1.6 1.6 0 0 1-1.6-1.6V12a1.6 1.6 0 0 1 1.6-1.6z',
           'M8.2 10.4V8a3.8 3.8 0 0 1 7.6 0v2.4', 'M12 14.6v2'],
    /* —— 图标归一补充（几何取自 Lucide 线性图标）—— */
    chevronDown: ['m6 9 6 6 6-6'],
    chevronRight: ['m9 18 6-6-6-6'],
    chevronLeft: ['m15 18-6-6 6-6'],
    chevronUp: ['m18 15-6-6-6 6'],
    home: ['m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M9 22V12h6v10'],
    monitor: ['M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M8 21h8', 'M12 17v4'],
    menu: ['M4 6h16', 'M4 12h16', 'M4 18h16'],
    panelLeft: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M9 3v18'],
    maximize: ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'],
    minimize: ['M8 3v3a2 2 0 0 1-2 2H3', 'M21 8h-3a2 2 0 0 1-2-2V3', 'M3 16h3a2 2 0 0 1 2 2v3', 'M16 21v-3a2 2 0 0 1 2-2h3'],
    pause: ['M8 4h1a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M15 4h1a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z'],
    skipBack: ['M19 20 9 12l10-8v16z', 'M5 19V5'],
    skipForward: ['M5 4l10 8-10 8V4z', 'M19 5v14'],
    volume2: ['M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z', 'M16 9a5 5 0 0 1 0 6', 'M19.364 18.364a9 9 0 0 0 0-12.728'],
    volumeX: ['M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z', 'm22 9-6 6', 'm16 9 6 6'],
    pictureInPicture: ['M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M12 10h6v4h-6z'],
    globe: ['M2 12h20', 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'],
    ban: ['m4.9 4.9 14.2 14.2'],
    fastForward: ['m13 19 9-7-9-7v14z', 'm2 19 9-7-9-7v14z'],
    rewind: ['m11 19-9-7 9-7v14z', 'm22 19-9-7 9-7v14z'],
    rotateCcw: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
    circleCheck: ['m9 12 2 2 4-4'],
    circleX: ['m15 9-6 6', 'm9 9 6 6'],
    triangleAlert: ['m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3', 'M12 9v4', 'M12 17h.01'],
    circleAlert: ['M12 8v4', 'M12 16h.01'],
    folderOpen: ['m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2'],
    archive: ['M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8', 'M10 12h4'],
    clipboard: ['M9 2h6a1 1 0 0 1 1 1v1H8V3a1 1 0 0 1 1-1z', 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2'],
    externalLink: ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'],
    image: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M9 9a2 2 0 1 1 0 .01', 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21'],
    package: ['m7.5 4.27 9 5.15', 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z', 'm3.3 7 8.7 5 8.7-5', 'M12 22V12'],
    messageSquare: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  };
  /* 兼容别名：连字符/旧名统一解析到 P 里的规范名 */
  var ALIAS = {
    'chevron-down': 'chevronDown', 'chevron-right': 'chevronRight',
    'chevron-left': 'chevronLeft', 'chevron-up': 'chevronUp',
    checkCircle: 'circleCheck', 'check-circle': 'circleCheck',
    xCircle: 'circleX', 'x-circle': 'circleX',
    'alert-triangle': 'triangleAlert', alertTriangle: 'triangleAlert', alert: 'triangleAlert',
    'circle-alert': 'circleAlert', 'folder-open': 'folderOpen',
    'rotate-ccw': 'rotateCcw', 'external-link': 'externalLink',
    'panel-left': 'panelLeft',
    fullscreen: 'maximize', 'exit-fullscreen': 'minimize',
    volume: 'volume2', mute: 'volumeX',
    pip: 'pictureInPicture', restore: 'rotateCcw',
    prev: 'skipBack', next: 'skipForward',
    'skip-back': 'skipBack', 'skip-forward': 'skipForward',
    'volume-2': 'volume2', 'volume-x': 'volumeX',
    'picture-in-picture': 'pictureInPicture',
    'fast-forward': 'fastForward',
    danmaku: 'messageSquare', 'message-square': 'messageSquare',
    x: 'close',
  };
  /* 需要圆点的（more 用三个 1.2 半径的点，比 h.01 更实在） */
  var DOTS = { more: [[6, 12], [12, 12], [18, 12]] };
  /* 实心圆也走描边（fill:none），和路径同一条 1.6 线，不要单独填色 */
  var CIRC = {
    sliders: [[8.9, 7.6, 2.2], [14.1, 16.4, 2.2]],
    audio: [[7, 17.5, 2.2], [16.4, 15.6, 2.2]],
    globe: [[12, 12, 9]],
    ban: [[12, 12, 9]],
    circleCheck: [[12, 12, 8.8]],
    circleX: [[12, 12, 8.8]],
    circleAlert: [[12, 12, 8.8]]
  };

  function resolve(name) {
    if (P[name]) return name;
    return ALIAS[name] && P[ALIAS[name]] ? ALIAS[name] : '';
  }

  function svg(name, size, opts) {
    var s = size || 16;
    var key = resolve(name);
    var d = key && P[key];
    if (!d) return '';
    var fill = opts && opts.fill ? 'currentColor' : 'none';
    var body = d.map(function (x) { return '<path d="' + x + '"/>'; }).join('');
    (DOTS[key] || []).forEach(function (c) {
      body += '<circle cx="' + c[0] + '" cy="' + c[1] + '" r="1.25" fill="currentColor" stroke="none"/>';
    });
    (CIRC[key] || []).forEach(function (c) {
      body += '<circle cx="' + c[0] + '" cy="' + c[1] + '" r="' + c[2] + '"/>';
    });
    return '<svg class="ico" viewBox="0 0 24 24" width="' + s + '" height="' + s + '" '
      + 'fill="' + fill + '" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" '
      + 'stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  /** 「图标 + 文字」：图标比文字略小，垂直居中靠 CSS 的 .ico 规则 */
  function text(name, label, size) { return svg(name, size) + '<span>' + label + '</span>'; }

  /** 图标按钮（关闭 / 返回这类）：全软件同一枚**圆角方 + 细描边图标**，
   *  也就是阅读器右上角那套（「软件内部的关闭功能通通换成
   *  阅读器内部的样式」）。attrs 原样拼进标签，调用方仍按 data-* 绑事件。 */
  function btn(name, label, attrs, size, opts) {
    var noTitle = !!(opts && opts.noTitle) || (!!attrs && /\bdata-notip\b/.test(attrs));
    return '<button class="ghost small iconbtn"' + (attrs ? ' ' + attrs : '')
      + ' type="button"' + (noTitle ? '' : ' title="' + label + '"')
      + ' aria-label="' + label + '">'
      + svg(name, size || 16) + '</button>';
  }

  return {
    svg: svg, text: text, btn: btn, has: function (n) { return !!resolve(n); },
    /* 跨文件逐字节一致的渲染常量（新增调用方直接引用，勿另存副本） */
    close15Html: '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    gearCogHtml: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/>'
      + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>',
    peekTogHtml: '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none"'
      + ' stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"'
      + ' aria-hidden="true"><rect x="2.5" y="7" width="19" height="10" rx="5"/>'
      + '<circle class="pd-tog-knob" cx="7.5" cy="12" r="2.6" fill="currentColor" stroke="none"/></svg>'
  };
})();

/* ---------------------------------------------------------------------------
   静态 HTML 里的图标按钮
       <button class="iconbtn" data-icon="close" data-icon-size="16">
   本文件在 </body> 前加载，元素已经解析完，直接补 SVG；动态生成的用
   ICON.btn()，不要走这里（有 data-icon-done 防重复，但别故意套两层）。
   --------------------------------------------------------------------------- */
(function () {
  function hydrate(root) {
    var list = (root || document).querySelectorAll('[data-icon]');
    Array.prototype.forEach.call(list, function (el) {
      if (el.getAttribute('data-icon-done')) return;
      var name = el.getAttribute('data-icon');
      if (!ICON.has(name)) return;
      var size = Number(el.getAttribute('data-icon-size')) || 16;
      el.insertAdjacentHTML('afterbegin', ICON.svg(name, size));
      el.setAttribute('data-icon-done', '1');
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { hydrate(); });
  } else {
    hydrate();
  }
  window.MH_ICON_HYDRATE = hydrate;
})();
