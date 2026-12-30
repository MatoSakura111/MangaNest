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
  var rules = {};       // 分类 → 库（设置页分类规则；不再参与上传默认库判定）
  var defKey = '';      // 默认上传库（唯一真源：config.defaultStore，接口 defaultKey）
  var loaded = false;
  /* 在线源那张卡的假 key。它**不是**库：不进 stores、不参与分类规则、
     也不会被 /api/channels 返回 —— 只是这张网格里的第三条路。 */
  var ONLINE_KEY = '__online';
  
  var CLOUD_KEY = '__cloud';

  function $(id) { return document.getElementById(id); }

  function rowOf(key) {
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
    return null;
  }

  /* 选库卡片的第三行只说凭据方式；频道 ID、桶名这类配置细节不摆在选择面板里。 */
  function authOf(row) {
    if (!row || row.provider !== 's3') return 'Bot 上传';
    return row.cfToken ? '账号 Token · 免密钥' : 'S3 密钥';
  }

  function effKey() {
    if (defKey && rowOf(defKey)) return defKey;
    if (defKey) return defKey;
    return (list[0] && list[0].key) || '';
  }

  function render() {
    var chip = $('runStoreChip');
    var swap = $('runStoreSwap');
    var btn = $('uploadDefaultStoreBtn');
    if (!chip && !swap && !btn) return;
    // 只有一个库 = 没得选：入口都藏起来（别摆假按钮）
    var many = list.length >= 2;
    if (chip) chip.hidden = !many;
    if (swap) swap.hidden = !many;
    if (btn) btn.hidden = !many;
    if (!many) return;
    // 目标只有一份真源：config.defaultStore → /api/channels 的 defaultKey
    var key = effKey();
    var r = rowOf(key) || list[0];
    var label = r ? r.label : '还没有选库';
    if (btn) {
      btn.textContent = '传到 ' + label;
      btn.title = '默认上传库：点这里切换（新加入队列的书传到这）';
      btn.setAttribute('aria-label', '默认上传库：' + label + '（点这里切换）');
    }
    if (chip) chip.title = '上传目标：' + label + ' · 点这里换一个库';
    if (swap) swap.title = '切换传到哪个库（现在：' + label + '）';
  }

  async function load(force) {
    if (loaded && !force) { render(); return; }
    try {
      var d = await api('/api/channels');
      list = (d && d.channels) || [];
      rules = (d && d.channelRules) || {};
      defKey = (d && (d.defaultKey || d.defaultStore)) || '';
      if (!rowOf(defKey) && list.length) defKey = list[0].key || '';
      loaded = true;
      render();
    } catch (e) {
      // 读不到就都不显示 —— 不猜一个库出来（render 见 list 为空会把入口一起藏掉）
      list = [];
      render();
    }
  }

  /** 加入队列时带上它：当前默认上传库的 key（唯一真源 defaultStore）。 */
  function key() { return effKey(); }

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
    var eff = ('current' in opts) ? opts.current : effKey();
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
          + '<b>在线源</b><span>网络</span>'
          + '<em>联网看，不占存储</em></button>') : '')
        + (opts.cloud ? ('<button type="button" class="storecard cloudtile'
          + (eff === CLOUD_KEY ? ' on' : '') + '" data-k="' + CLOUD_KEY + '"'
          + ' title="云端清单：看云端库里有什么，能取回本机">'
          + '<b>云端</b><span>云端清单</span>'
          + '<em>看云端库有什么，能取回本机</em></button>') : '') + '</div>'
        + (cat
          ? '<label class="storechk"><sl-switch id="storeRemember"></sl-switch>'
            + '<span>以后「' + esc(cat) + '」这个分类都用它</span></label>'
          : (opts.hint ? '<p class="hint">' + esc(opts.hint) + '</p>'
            : '<p class="hint">选中的库会作为默认上传库，新加入队列的书都传到它。</p>'))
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

  /** 漫画库顶栏的默认上传库按钮：选完立即调 POST /api/channels/default 持久化并刷新。 */
  async function openPicker() {
    if (!loaded) { try { await load(false); } catch (e) { } }
    var row = await pick({ title: '默认上传库', current: effKey() });
    if (!row || !row.key) return;
    try {
      var r = await post('/api/channels/default', { key: row.key });
      if (r && r.ok === false) throw new Error((r && r.error) || '设置失败');
      defKey = row.key;
      render();
      toast('默认上传库已切换为：' + row.label, 3200);
      await load(true);
    } catch (e) {
      toast('切换默认上传库失败：' + ((e && e.message) || e), 5000);
      try { await load(true); } catch (e2) { }
    }
  }

  function init() {
    if ($('uploadDefaultStoreBtn')) $('uploadDefaultStoreBtn').onclick = openPicker;
    if ($('runStoreChip')) $('runStoreChip').onclick = openPicker;
    if ($('runStoreSwap')) $('runStoreSwap').onclick = openPicker;
    load(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  /* 对外：key / defaultKey（入队时带上默认上传库）、pick（选库面板 —— 漫画库搬家/加入队列到…也用它）、
     load（设置页改完库要刷新）、open（顶栏默认上传库按钮）、_state（自检/调试）。 */
  /* ready()：库表有没有加载过。openStorePicker 用它决定"要不要等网络"。 */
  return { key: key, defaultKey: key, load: load, open: openPicker, pick: pick,
           ready: function () { return loaded; },
           /* 在线源那张卡的 key 要能被外面拿到：漫画库要靠它判断"当前是不是在
 在线源"，从而把高亮打在那张卡上。 */
           onlineKey: ONLINE_KEY,
           cloudKey: CLOUD_KEY,
           stores: function () { return list.slice(); },
           _state: function () { return { list: list, defKey: defKey }; } };
})();
