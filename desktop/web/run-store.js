/* ============================================================================
 上传前选库
   ----------------------------------------------------------------------------
   「怎么切换漫画上传时放哪个库？这个切换入口在哪你认为比较好」

   结论：入口就放在**上传页**，因为决定发生在这一屏（选书 → 加入队列）。
   而且**常显**，不做下拉 —— 「下拉里藏着的第二个选项等于没有」。

：行尾那个「换…」文字按钮删了（「本来就能按，你搞个换…干啥」）。
：连那一行也搬走了 —— 现在库标签在**标题栏**（#shell 的 #runStoreChip），
   上传页那 28px 行高还给书单。「这个放到中间有空余的区域吧，
   空间不够可以把传到这两个废物字删掉」，所以标签前面没有「传到」了。
   · 只在**上传页**出现：CSS 按 body[data-tab="run"] 收放，这里只管库的个数；
   · 只有一个库时，标签和工具条那颗 ⇄ 一起隐藏（没什么可换的，别摆假按钮）；
   · 两处都能点，开的是同一个面板；面板是一个小网格：一条库一张卡，
     点哪张就是哪张，没有二次确认；
   · 底部可选「以后这个分类都用它」—— 那是写进分类规则（设置页那张表），
     和「这一次」是两件事，所以给个勾选框而不是偷偷写配置。

   这个选择是**进程内**的当前目标，但也落一次盘（config.json 的 `runStore`）：
   「此处每次重启都是 telegram，我需要选定后保留设置」。
   优先级：本次手动选的 → 分类规则 → 上次选的 → 默认库 → 第一个库。
   （分类规则永远压过 runStore：那是他明确写的"这个分类固定传这里"。）
   ============================================================================ */
var RUNSTORE = (function () {
  var list = [];        // /api/channels 的 channels
  var rules = {};       // 分类 → 库
  var defKey = '';      // 默认库
  var cur = '';         // 本次会话选的（'' = 还没定）
  var saved = '';       // 上次选的（config.json 的 runStore，重启后还在）
  var loaded = false;
  /* 在线源那张卡的假 key。它**不是**库：不进 stores、不参与分类规则、
     也不会被 /api/channels 返回 —— 只是这张网格里的第三条路。 */
  var ONLINE_KEY = '__online';
  
  var CLOUD_KEY = '__cloud';

  function $(id) { return document.getElementById(id); }

  /** 当前分类筛选（上传页那条分类条）。⚠ ui-generate.js 用 `let` 声明，
   *  在那个脚本求值之前访问会抛 TDZ —— 所以这里兜一层，读不到就当"全部"。 */
  function curCat() {
    try { return (typeof scanCategory === 'string') ? scanCategory : ''; }
    catch (e) { return ''; }
  }

  function rowOf(key) {
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
    return null;
  }

  /* 副标题只写类型，不把频道 ID / 桶名这类配置细节摆到界面上。 */
  function metaOf(row) {
    if (!row) return '';
    return row.provider === 's3' ? '云存储' : 'Telegram';
  }

  /* 选库卡片的第三行只说凭据方式；频道 ID、桶名这类配置细节不摆在选择面板里。 */
  function authOf(row) {
    if (!row || row.provider !== 's3') return 'Bot 上传';
    return row.cfToken ? '账号 Token · 免密钥' : 'S3 密钥';
  }

  function render() {
    var chip = $('runStoreChip');
    var swap = $('runStoreSwap');
    if (!chip && !swap) return;
    // 只有一个库 = 没得选，标题栏那枚标签和工具条那颗 ⇄ 都不出现（别让人以为能换）
    var many = list.length >= 2;
    if (chip) chip.hidden = !many;
    if (swap) swap.hidden = !many;
    if (!many) return;
    // cur 为空 = 没手动指定，按「分类规则 → 上次选的 → 默认库」走（后端也是这么算的）
    var cat = curCat();
    var key = cur || rules[cat] || saved || defKey || (list[0] && list[0].key) || '';
    var byRule = (!cur && !!rules[cat] && rules[cat] === key) ? ' · 按分类规则' : '';
    var r = rowOf(key) || list[0];
    var label = r ? r.label : '还没有选库';
    if ($('runStoreName')) $('runStoreName').textContent = label;
    if ($('runStoreMeta')) $('runStoreMeta').textContent = (r ? metaOf(r) : '') + byRule;
 // 标题栏里没有「传到」两个字了（用户：「这两个废物字」），
    // 所以悬停说明要把话说全；⇄ 那颗同样 —— 光一个图标说不清"换的是什么"。
    if (chip) chip.title = '上传目标：' + label + ' · 点这里换一个库';
    if (swap) swap.title = '切换传到哪个库（现在：' + label + '）';
  }

  async function load(force) {
    if (loaded && !force) { render(); return; }
    try {
      var d = await api('/api/channels');
      list = (d && d.channels) || [];
      rules = (d && d.channelRules) || {};
      defKey = (d && d.defaultKey) || '';
      /* 上次选的那个库（config.json 的 runStore）。
         读不到就保持原值 —— 不能把"记住了 R2"这种状态清成默认库。 */
      try {
        var c = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
        var cfg = (c && c.config) || c || {};
        if ('runStore' in cfg) saved = String(cfg.runStore || '');
      } catch (e) { /* 读不到配置：这一次按默认库走，别因此把库表也弄丢 */ }
      loaded = true;
      render();
    } catch (e) {
      // 读不到就都不显示 —— 不猜一个库出来（render 见 list 为空会把两处入口一起藏掉）
      list = [];
      render();
    }
  }

  /** 加入队列时带上它。空串 = 让后端按分类规则/默认库算。 */
  function key() { return cur || rules[curCat()] || saved || ''; }

  /** 选定就记住（「我需要选定后保留设置」）。
   *  POST /api/config 是合并保存、没有白名单，只发这一个键不会动别的设置；
   *  存不上不拦路 —— 这一次照样按 cur 传，只是下次重启会回到老目标。 */
  function persist(k) {
    saved = k;
    try {
      Promise.resolve(post('/api/config', { runStore: k })).catch(function (e) {
        toast('目标库没能记住：' + ((e && e.message) || e), 5000);
      });
    } catch (e) {
      toast('目标库没能记住：' + ((e && e.message) || e), 5000);
    }
  }

  /** 勾了「以后这个分类都用它」才写分类规则 —— 只影响这一次的选择不碰配置。 */
  async function remember(cat, k) {
    try {
      var d = await api('/api/channels');
      var rl = (d && d.channelRules) || {};
      if (k) rl[cat] = k; else delete rl[cat];
      await post('/api/channels', {
        channels: (d && d.channels) || [], channelRules: rl,
        defaultKey: (d && d.defaultKey) || ''
      });
      rules = rl;
    } catch (e) {
      toast('分类规则没存上：' + ((e && e.message) || e), 5000);
    }
  }

  /** 选库面板：一条库一张卡，点哪张就是哪张。
   *  两个调用方共用这一份：上传页换库（openPicker）、漫画库批量搬家（BATCH.batchMoveStore）。
   *  opts.rememberFor：给了分类名才多一行「以后这个分类都用它」，勾了才写分类规则。
   *  opts.title / opts.current：标题与高亮项（搬家时高亮的是"这本书现在在哪个库"）。
   *  opts.allowAll：多一张「全部库」卡（漫画库按库筛选用它，选它 = 不筛）。
   *  返回 Promise<row|null>：给的是那一行（label / provider / 桶或频道都在里面），
   *  取消 / Esc / 点外面都回 null。 */
  /* 标题栏在模态**之上**（#shell 的 z-index 10060 > .modal 的 90，这是为了让窗口按钮
     永远点得到），所以开着面板时那枚库标签还能点。不拦就会一层层往上叠，
     每层各带一张 rgba(10,14,20,.42) 的遮罩 —— 越点越黑。
     和教程弹层一个口径：同一时刻只许有一个。 */
  var picking = false;

  function pick(opts) {
 /*：picking 是"面板还开着"的锁，只在 done 里解开。万一上一次的节点
       被别处摘掉、或退场动画在窗口切走时停摆，这把锁就永远解不开 —— 表现是
       点「库」怎么点都没反应、重启才好。开新面板前先跟 DOM 对一次账。 */
    if (picking && !document.querySelector('.modal .storebox')) picking = false;
    if (picking) return Promise.resolve(null);
    picking = true;
    opts = opts || {};
    var cat = opts.rememberFor || '';
    // 'current' in opts：'' 是**合法值**（= 全部库），不能当成"没传"再退回上传目标
    var eff = ('current' in opts) ? opts.current
      : (cur || rules[cat] || saved || defKey || (list[0] && list[0].key) || '');
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'modal';
      wrap.innerHTML = '<div class="modalbox storebox" style="width:min(560px,94vw)">'
        + '<div class="mhead"><b>' + esc(opts.title || '传到哪个库') + '</b>'
        + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
        + '<div class="mbody">'
        + '<div class="storepick' + (opts.cloud ? ' fiveup' : '') + '">'
        + (opts.allowAll ? ('<button type="button" class="storecard allstore' + (!eff ? ' on' : '')
          + '" data-k=""><b>全部藏书</b><span>不筛</span>'
          + '<em>所有书都显示</em></button>') : '')
        + list.map(function (r) {
          return '<button type="button" class="storecard' + (r.key === eff ? ' on' : '')
            + '" data-k="' + esc(r.key) + '">'
            + '<b>' + esc(r.label) + '</b>'
            + '<span>' + esc(r.provider === 's3' ? '云存储' : '频道') + '</span>'
            + '<em>' + esc(authOf(r)) + '</em></button>';
        }).join('')
        /* 在线源也摆在这一格里：它和「书存在哪个云」不是一回事，但对用户来说
           同一个问题（"我这一屏看的是哪儿的内容"），所以不往一级菜单借位置。
           它**不进 stores**，只是这张网格里多出来的一条路。 */
        + (opts.online ? ('<button type="button" class="storecard onlinetile'
          + (eff === ONLINE_KEY ? ' on' : '') + '" data-k="' + ONLINE_KEY + '"'
          + ' title="在线源：联网看，不占存储">'
          + '<b>在线源<i class="wip">尚未完成</i></b><span>网络</span>'
          + '<em>联网看，不占存储</em></button>') : '')
        + (opts.cloud ? ('<button type="button" class="storecard cloudtile'
          + (eff === CLOUD_KEY ? ' on' : '') + '" data-k="' + CLOUD_KEY + '"'
          + ' title="云端清单：看云端库里有什么，能取回本机">'
          + '<b>云端</b><span>云端清单</span>'
          + '<em>看云端库有什么，能取回本机</em></button>') : '') + '</div>'
        + (cat
          ? '<label class="storechk"><input type="checkbox" id="storeRemember">'
            + '<span>以后「' + esc(cat) + '」这个分类都用它</span></label>'
          : (opts.hint ? '<p class="hint">' + esc(opts.hint) + '</p>'
            : '<p class="hint">想把某个分类固定传到某个库，先在分类条里选中分类，再点库标签。</p>'))
        + '</div></div>';
      document.body.appendChild(wrap);

      var closed = false;
      function done(k) {
        if (closed) return;
        closed = true;
        picking = false;
        document.removeEventListener('keydown', onKey, true);
        MHMOTION.leave(wrap);
        resolve(k);
      }
      function onKey(e) {
        if (e.key === 'Escape' || e.key === 'Esc') { e.stopPropagation(); done(null); }
      }
      document.addEventListener('keydown', onKey, true);
      wrap.querySelector('[data-v="no"]').onclick = function () { done(null); };
      wrap.onclick = function (ev) { if (ev.target === wrap) done(null); };

      wrap.querySelectorAll('[data-k]').forEach(function (b) {
        b.onclick = function () {
          var k = b.getAttribute('data-k');
          var rmEl = $('storeRemember');
          var rememberIt = !!(rmEl && rmEl.checked);
          done(k === '' ? { key: '', label: '全部藏书' }
            : (k === ONLINE_KEY ? { key: ONLINE_KEY, label: '在线源', online: true }
              : (k === CLOUD_KEY ? { key: CLOUD_KEY, label: '云端', cloud: true }
                : rowOf(k))));
          if (rememberIt && cat && k !== ONLINE_KEY && k !== CLOUD_KEY) remember(cat, k);
        };
      });
    });
  }

  /** 上传页那两个入口（标题栏库标签 / 工具条 ⇄）：选完就是"这一次传到它"，
   *  同时**记住**，下次启动还是它。 */
  function openPicker() {
    var cat = curCat();
    pick({ rememberFor: cat }).then(function (row) {
      if (!row) return;
      cur = row.key;
      if (!row.online) persist(row.key);   // 在线源不是库，别写进 runStore
      render();
      toast('这次传到：' + row.label, 3200);
    });
  }

  function init() {
    if ($('runStoreChip')) $('runStoreChip').onclick = openPicker;
    if ($('runStoreSwap')) $('runStoreSwap').onclick = openPicker;
    load(false);
 /*：这里原来绑的是 `nav button[data-tab="run"]` 的 click ——
       上传页签删掉之后那个按钮不存在了，querySelector 返回 null，
       整个 init() 直接抛错，标题栏那颗「传到 ● 库名」就再也没绑上过。
       现在切页不经过 nav，改成"每次点开面板前重新拉一次库表"（openPicker 里做）。 */
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  /* 对外：key（入队时带上）、pick（选库面板 —— 漫画库批量搬家也用它）、
     load（设置页改完库要刷新）、open（上传页那两个入口）、_state（自检/调试）。 */
  /* ready()：库表有没有加载过。openStorePicker 用它决定"要不要等网络"。 */
  return { key: key, load: load, open: openPicker, pick: pick,
           ready: function () { return loaded; },
           /* 在线源那张卡的 key 要能被外面拿到：漫画库要靠它判断"当前是不是在
 在线源"，从而把高亮打在那张卡上。 */
           onlineKey: ONLINE_KEY,
           cloudKey: CLOUD_KEY,
           stores: function () { return list.slice(); },
           _state: function () { return { list: list, cur: cur, saved: saved }; } };
})();
