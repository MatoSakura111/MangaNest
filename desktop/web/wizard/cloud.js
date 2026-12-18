/** 向导子模块：cloud.js（从 wizard.js 拆分）：云存储那一步（R2 / B2 / 自动建桶）。 */
window.MHWIZ_CLOUD = function (W) {
  'use strict';
  /* ---------------------------- 云存储那一步 ---------------------------- */

  /** 上一次画的是哪家。只用来判断"要不要把状态行清回「还没连上」"——
   *  同一个服务商反复进来时清一次，会把刚探到的「已连上」闪掉。 */
  var s3LastV = '';

  /** 两家共用同一套格子（DOM 只有一份），所以**每家各存一份值**。
   *  不存的话：R2 填好的 pub-xxx.r2.dev 会跟着你切到 B2 那一屏，
   *  看着像"B2 也能用 r2.dev"；两把密钥更糟 —— 会把 R2 的钥匙存成 B2 的。 */
  var s3Slot = { r2: null, b2: null };

 /** 抽屉也各开各的。以前只有一个 <details>，B2 一展开 R2 那边也开着 ——
   *  用户：「r2，b2 的抽屉是居然共用的」。B2 没有一键准备，第一次进来默认摊开。 */
  var s3Open = { r2: false, b2: true };

  /** 「因为已经配过，所以帮你摊开」每家只做一次 —— 用户手动合上之后就别再顶开。 */
  var s3AutoOpened = { r2: false, b2: false };

 /**：「用这把 API Token 直接读写」那条路。验过之后才有值，
   *  存进库就是 cfToken / cfAccount —— 有了它**不需要 S3 密钥**（见 backend/cfr2.py）。 */
  var S3_CF = { token: '', account: '' };

  /** 当前选的是哪家。两张卡都摆在界面上（不是下拉），点了立刻换模板。 */
  function s3Vendor() {
    var on = document.querySelector('.wzs3vend button.on');
    return (on && on.getAttribute('data-v') === 'b2') ? 'b2' : 'r2';
  }

  /** 一条库是 R2 还是 B2 —— 只能看 endpoint：`provider` 两家都叫 's3'。 */
  function s3Kind(row) {
    var ep = String((row && row.endpoint) || '');
    if (ep.indexOf('r2.cloudflarestorage.com') >= 0) return 'r2';
    if (ep.indexOf('backblazeb2.com') >= 0) return 'b2';
    return '';
  }

 /** 状态行。明确要求「图片转发」那步是典范，那就照它的 `.wz-line`：
   *  一眼能看出「现在连没连上、连的是哪个桶」，不用点开抽屉去猜。 */
  function s3Line(k, text) {
    var el = W.$id('wzS3Line');
    if (!el) return;
    el.setAttribute('data-k', k || 'wait');
    var b = el.querySelector('b'), s = el.querySelector('span');
    if (b) b.textContent = s3Vendor() === 'b2' ? 'B2' : 'R2';
    if (s) s.innerHTML = text;
  }

 /** 「手动填写」抽屉只**开**、不关：该露的时候自动摊开，
   *  其余时候保持用户自己拨的开关 —— 帮人展开可以，替人合上就是抢开关。 */
  function s3MoreOpen() {
    var d = W.$id('wzS3More');
    if (!d) return;
    d.open = true;
    s3Open[s3LastV || 'r2'] = true;        // 记在这家名下：切走再回来还是开的
  }

  /** 把已存的那条云存储读回来：状态行写实况，抽屉里的空格子顺手填上。
   *
   *  以前这五个格子进来永远是空的，用户看不出"我到底配过没有"，
   *  只能靠下面那句"存上了但连不通"反推。
   *  ⚠ 只填空格子：用户已经打进去的字一个都不覆盖（他可能正在改）。
   *  ⚠ 状态行不是关键路径：`api()` 已经用 mhErr 记过一条，这里不重复报错。 */
  var s3SyncSeq = 0;
  async function s3Sync() {
    var v = s3Vendor(), seq = ++s3SyncSeq, d;
    try {
      d = await api('/api/channels');
    } catch (e) {
      return;                              // 读不到就维持现状（别把"还没连上"当结论）
    }
    if (seq !== s3SyncSeq) return;          // 等回来时又换了服务商 / 又进来一次，这份结果作废
    var list = (d && d.channels) || [], row = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].provider === 's3' && s3Kind(list[i]) === v) { row = list[i]; break; }
    }
    if (!row) { s3Line('wait', '还没连上'); return; }
    var bEl = W.$id('wzS3Bucket'), pEl = W.$id('wzS3Public'), aEl = W.$id('wzS3Acct');
    if (bEl && !bEl.value) bEl.value = row.bucket || '';
    if (pEl && !pEl.value) pEl.value = row.publicBase || '';
    if (aEl && !aEl.value) {
      var m = /^https:\/\/([a-z0-9-]+)\.r2\.cloudflarestorage\.com/i.exec(String(row.endpoint || ''));
      if (m) aEl.value = m[1];
    }
    /* 配过的人进来是来改的，抽屉摊开 —— 但**每家只自动摊一次**：
       他手动合上之后切来切去，不该被反复顶开。 */
    if (!s3AutoOpened[v]) { s3AutoOpened[v] = true; s3MoreOpen(); }
    /* 只写「已配好」，不写「已连上」：这条记录在不在是配置里能读到的，
       连不连得通只有真探一次才知道 —— 拿绿点冒充"通"正是这个项目反复踩的坑。 */
    s3Line('wait', '已配好：桶 ' + esc(row.bucket || '?') + ' · 出图 ' + esc(row.publicBase || '?'));
  }

  /* 两张卡的「详情」：「在这两个空位搞个选项，里面对应着详细的介绍，
     从原理到实现等从头到尾写，副标题是首先说明的。这样就防止小白担心」。
     ⚠ 顺序是刻意的：**先解释副标题那句话**（他就是被那句话吸引进来的），再讲原理、
     钱、要准备什么、常见担心。别一上来讲 S3 协议，小白看到第二段就走了。 */
  var S3_DOC = {
    r2: {
      name: 'Cloudflare R2', sub: '看图不收流量费',
      html: [
        '<h4>先解释副标题：为什么说「看图不收流量费」</h4>',
        '<p>云存储收两笔钱：<b>存</b>（占空间）和<b>取</b>（把图发出去）。「出网」就是取这一半 —— '
          + '图从 Cloudflare 的服务器传到你或别人的屏幕上。<b>R2 对出网一分不收</b>：你自己反复刷、'
          + '把链接发群里让人看，都不会产生流量账单。它只在「存」上收钱，10 GB 以内免费。</p>',
        '<h4>它到底是什么</h4>',
        '<p>Cloudflare 的「对象存储」。不是网盘：没有文件夹、没有登录页，每个文件都有一个'
          + '能直接打开的网址 —— 你把一页图传进一个「桶」（bucket），它就变成 '
          + '<code>https://公开地址/mh/书id/p0001.jpg</code>，谁拿到网址都能直接看到。'
          + '这正是阅读页要的：页面里只放一个 <code>&lt;img src="…"&gt;</code>，浏览器自己去取。</p>',
        '<p>它说的是 S3 协议（亚马逊定的标准），所以这款软件用同一套代码就能连 R2 / B2 / '
          + '腾讯云 COS / 阿里云 OSS —— 换服务商不用换软件。</p>',
        '<h4>在这款软件里它怎么被用</h4>',
        '<ul><li><b>上传</b>：每一页图直接写进你的桶，阅读页里记下它的公开地址。</li>'
          + '<li><b>阅读</b>：浏览器直接向 R2 取图，<b>不经过本软件</b> —— 关掉软件、换台电脑，'
          + '链接照样能看。</li>'
          + '<li><b>删掉软件</b>：图还在 R2 上，桶里的东西不会自己消失。</li></ul>',
        '<h4>钱（10 GB 以内一分不花）</h4>',
        '<ul><li>存储：<b>10 GB 免费</b>（约一两万页漫画），超出 $0.015/GB/月。</li>'
          + '<li>看图（出网）：<b>不收钱</b>，看多少都不收。</li>'
          + '<li>请求：每月 100 万次写 / 1000 万次读免费，个人根本碰不到。</li>'
          + '<li>开通要绑一张卡做验证；10 GB 以内不会扣钱。</li></ul>',
        '<h4>你要准备什么</h4>',
        '<p>一个 Cloudflare 账号。回到这一页：粘一个 API Token 点「一键准备」，桶、公开地址、'
          + 'S3 密钥它全办好，不用你再填别的。</p>',
        '<h4>那个 API Token 怎么拿（30 秒）</h4>',
        '<ul><li>点向导里那行「打开「创建令牌」↗」—— <b>名字和权限已经带在链接里</b>，'
          + '落地就是填好的（权限栏要是空的，手选 <b>Workers R2 Storage · 编辑</b>）。</li>'
          + '<li>「TTL / 过期时间」<b>留空就是永不过期</b>，这是要选的那一档：这把 Token 同时是'
          + '上传凭据的源头，留空才能「粘这一次，以后不用再管」。填了天数的话，到期那一刻上传会停'
          + '（看图走公开地址，不受影响），得回来换一把。</li>'
          + '<li>下滑到右下角点 <b>Continue to summary</b> → <b>Create Token</b>。</li>'
          + '<li>把生成的那串令牌复制回来，粘进上面的框，点「一键准备」。</li></ul>',
        '<h4>S3 密钥不用你建</h4>',
        '<ul><li>R2 的 Access Key 就是<b>这个 Token 的 id</b>，Secret 是<b>Token 值的 sha256</b> —— '
          + '软件自己会算，「手动填写」里那两格<b>空着就行</b>。</li>'
          + '<li>只有 B2 / MinIO / COS / OSS（不是 R2）才需要手填那两格。</li>'
          + '<li>粘贴错钥匙的典型症状：<code>Credential access key has length 53, should be 32</code>。</li></ul>',
        '<h4>想连「账户级权限」都不留（可选）</h4>',
        '<p>上面那把 Token 的权限是<b>整个 R2</b>（能建桶、能读写所有桶）。要是打算长期把它存在'
          + '软件里、又不想留这么大权限，就单独建一把只动得了这个桶的：R2 → '
          + '<b>Manage R2 API Tokens</b> → <b>Create User API Token</b>，权限选 '
          + '<b>Object Read &amp; Write</b>、<b>只勾这个桶</b>、<b>TTL 留空</b>。</p>',
        '<p>建完它会摆出 <b>32 位 Access Key</b> + <b>64 位 Secret Access Key</b>'
          + '（有的页面同时给你一个 <code>cfut_</code> 开头的令牌值）：'
          + '有令牌值就粘上面那一格，软件自己算钥匙；只给了两把钥匙就填下面「手动填写」那两格。'
          + '两条路都<strong>不会过期</strong>，差别只有「一键准备」里建桶 / 改公开地址那几步要'
          + '账户级权限 —— 桶早就有了，用不上。</p>',
        '<h4>常见担心</h4>',
        '<ul><li><b>会不会偷偷扣钱？</b>10 GB 以内 + 出网免费，正常用不产生账单；'
          + '只有存超过 10 GB 才开始计费。</li>'
          + '<li><b>会不会限速？</b><code>r2.dev</code> 那个地址官方只建议测试用、有速率限制；'
          + '绑自己的域名就没有。</li>'
          + '<li><b>别人能看到我别的书吗？</b>公开桶的地址是可猜的（同一本书的图在同一前缀下），'
          + '别把私密内容放进去。</li></ul>'
      ].join('')
    },
    b2: {
      name: 'Backblaze B2', sub: '建桶就有公开地址',
      html: [
        '<h4>先解释副标题：为什么说「建桶就有公开地址」</h4>',
        '<p>出图需要一个能直接打开的网址。B2 的桶设成 <b>Public</b> 之后，它直接给你 '
          + '<code>https://f000.backblazeb2.com/file/桶名/001.jpg</code> 这样的地址，能长期用 —— '
          + '<b>不用为了出图去买域名、改 DNS</b>。（R2 给的 <code>r2.dev</code> 地址官方只建议测试用，'
          + '正经用要绑自己的域名，这就是两家的差别。）</p>',
        '<h4>它到底是什么</h4>',
        '<p>Backblaze 的「对象存储」，跟 R2 是同一类东西（同样说 S3 协议）：桶 + 文件 + 一个公开网址。'
          + 'Backblaze 是做备份起家的老厂，B2 的特点是<b>存得便宜</b>。</p>',
        '<h4>在这款软件里它怎么被用</h4>',
        '<p>和 R2 一模一样：上传把图写进桶，阅读时浏览器直接取公开地址；关掉软件也能看，'
          + '删掉软件图还在。</p>',
        '<h4>钱（10 GB 以内一分不花）</h4>',
        '<ul><li>存储：<b>10 GB 免费</b>，超出 $0.006/GB/月（比 R2 便宜一半多）。</li>'
          + '<li>下载：每月免费额度 = 存储量的 3 倍 —— 10 GB 库存就是 30 GB/月'
          + '（约 680 本看一遍）；超出 $0.01/GB。</li>'
          + '<li>不用买域名，也不用为了出图做任何额外配置。</li></ul>',
        '<h4>你要准备什么</h4>',
        '<p>注册 → 建一个 <b>Public</b> 桶 → 在 Application Keys 建一对密钥 → 回这一页填五个值'
          + '（桶名 / keyID / applicationKey / 公开地址 / 区域）。</p>',
        '<h4>常见担心</h4>',
        '<ul><li><b>下载额度用完了会怎样？</b>超出的部分按 $0.01/GB 计费，不会停服；'
          + '一个月看不完 680 本基本碰不到。</li>'
          + '<li><b>会不会限速？</b>B2 的公开地址没有 <code>r2.dev</code> 那种"只建议测试"的限制。</li></ul>'
      ].join('')
    }
  };

  /** 打开某家的整篇说明。
   *  ⚠ 弹窗默认 z-index 90，而向导是 10150 的固定层 —— 不提层级的话弹窗会被压在卡片底下
   *    （用户只会看到"点了没反应"）。 */
  function s3Doc(kind) {
    var d = S3_DOC[kind];
    if (!d) return;
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.style.zIndex = '10160';
    wrap.innerHTML = '<div class="modalbox s3docbox">'
      + '<div class="mhead"><b>' + esc(d.name) + ' · ' + esc(d.sub) + '</b>'
      + '<button class="ghost small" type="button" data-v="no">关闭</button></div>'
      + '<div class="mbody s3doc">' + d.html + '</div></div>';
    document.body.appendChild(wrap);

    var closed = false;
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      MHMOTION.leave(wrap);
    }
    function onKey(e) {
      if (e.key === 'Escape' || e.key === 'Esc') { e.stopPropagation(); close(); }
    }
    document.addEventListener('keydown', onKey, true);
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
  }

  /** 换服务商 = 换模板。R2 要「账户 ID」拼 endpoint；B2 的 endpoint 由区域拼，
   *  没有"账户 ID"这个概念 —— 所以那一格直接藏掉，别让人对着空框猜。
   *  区域只在 B2 出现（R2 恒为 auto，摆出来纯属多填一格）。 */
  function s3Fill() {
    var v = s3Vendor();
    var acctBox = W.$id('wzS3AcctBox'), regBox = W.$id('wzS3RegionBox');
    var where = W.$id('wzS3Where');
    if (v === 'b2') {
      if (acctBox) acctBox.style.display = 'none';
      if (regBox) regBox.style.display = '';
      var autoBox = W.$id('wzS3AutoBox');
      if (autoBox) autoBox.style.display = 'none';
      if (W.$id('wzS3AkLabel')) W.$id('wzS3AkLabel').textContent = 'keyID';
      if (W.$id('wzS3SkLabel')) W.$id('wzS3SkLabel').textContent = 'applicationKey';
      if (W.$id('wzS3Ak')) W.$id('wzS3Ak').placeholder = 'Application Keys 里给的 keyID';
      if (W.$id('wzS3Sk')) W.$id('wzS3Sk').placeholder = 'applicationKey（只显示一次）';
      if (W.$id('wzS3Public')) W.$id('wzS3Public').placeholder = 'https://f004.backblazeb2.com/file/桶名/';
      if (where) where.innerHTML = '在 <a href="https://secure.backblaze.com/b2_buckets.htm" target="_blank" rel="noopener">B2 控制台 ↗</a>'
        + ' 建一个 <b>Public</b> 桶，记下它的 <b>Region</b>（桶详情里有，例如 us-west-004）；'
        + '公开地址就是那个桶的 <b>Friendly URL</b>，末尾要带 <code>/</code>。';
    } else {
      if (acctBox) acctBox.style.display = '';
      if (regBox) regBox.style.display = 'none';
      var autoBox2 = W.$id('wzS3AutoBox');
      if (autoBox2) autoBox2.style.display = '';
      if (W.$id('wzS3AkLabel')) W.$id('wzS3AkLabel').textContent = 'Access Key ID';
      if (W.$id('wzS3SkLabel')) W.$id('wzS3SkLabel').textContent = 'Secret Access Key';
      if (W.$id('wzS3Ak')) W.$id('wzS3Ak').placeholder = '32 位（不是上面那个 Token）';
      if (W.$id('wzS3Sk')) W.$id('wzS3Sk').placeholder = '64 位，只显示一次';
      if (W.$id('wzS3Public')) W.$id('wzS3Public').placeholder = 'https://pub-xxxx.r2.dev/';
      if (where) where.innerHTML = '在 <a href="https://dash.cloudflare.com/?to=/:account/r2" target="_blank" rel="noopener">R2 控制台 ↗</a>'
        + ' 右上角能看到 <b>账户 ID</b>；桶建好后在 Settings → Public access 开 <code>r2.dev</code>，'
        + '给你的 <code>pub-xxxx.r2.dev</code> 就是「公开地址」。';
    }
    /* 换服务商才清状态行：同一个服务商反复进来，别把"已连上"闪成"还没连上" */
    if (v !== s3LastV) {
      var bEl = W.$id('wzS3Bucket'), pEl = W.$id('wzS3Public');
      var aEl = W.$id('wzS3Ak'), kEl = W.$id('wzS3Sk'), dEl = W.$id('wzS3More');
      if (s3LastV && bEl && pEl && aEl && kEl) {   // 先把上一家填的存起来
        s3Slot[s3LastV] = { bucket: bEl.value, pub: pEl.value, ak: aEl.value, sk: kEl.value };
        if (dEl) s3Open[s3LastV] = !!dEl.open;     // 抽屉的开合也归各家自己
        var keep = s3Slot[v] || { bucket: '', pub: '', ak: '', sk: '' };   // 再放回这一家那份
        bEl.value = keep.bucket;
        pEl.value = keep.pub;
        aEl.value = keep.ak;
        kEl.value = keep.sk;
        if (dEl) dEl.open = !!s3Open[v];
      }
      s3LastV = v;
      s3Line('wait', '还没连上');
    }
    s3Sync();
  }

  function s3Build() {
    var v = s3Vendor();
    var acct = (W.$id('wzS3Acct').value || '').trim();
    var region = (W.$id('wzS3Region').value || '').trim() || (v === 'b2' ? 'us-west-004' : 'auto');
    var row = {
      key: 'cloud',
      label: v === 'r2' ? 'R2 图床' : 'B2 存储',
      provider: 's3', kind: 'pages',
      endpoint: v === 'r2' ? ('https://' + acct + '.r2.cloudflarestorage.com')
                           : ('https://s3.' + region + '.backblazeb2.com'),
      region: region,
      bucket: (W.$id('wzS3Bucket').value || '').trim(),
      accessKey: (W.$id('wzS3Ak').value || '').trim(),
      secretKey: (W.$id('wzS3Sk').value || '').trim(),
      publicBase: (W.$id('wzS3Public').value || '').trim(),
      prefix: 'mh', quotaGB: 10,
    };
 /*：验过的 API Token 一起存进去 —— driver 看到它就走 cfr2，不碰 S3 密钥 */
    if (S3_CF.token && S3_CF.account) {
      row.cfToken = S3_CF.token;
      row.cfAccount = S3_CF.account;
    }
    return row;
  }

 /** 一把 Cloudflare API Token 把桶准备好。
   *
   *  为什么这步在后端：Cloudflare 的 API 不给浏览器跨域（Worker 那步就是因此退回
   *  本机工具的）。后端用 urllib + netproxy 直接调，用户不用装任何东西。
   *
   *  **只建桶和公开地址**：S3 密钥那个接口 Cloudflare 没公开文档，body 靠猜，
   *  猜错可能建出权限过宽的令牌 —— 所以那一步永远让用户点链接手动建（30 秒）。
   */
  async function s3Auto(btn) {
    var tokEl = W.$id('wzS3Token'), noteEl = W.$id('wzS3AutoNote');
    var tok = (tokEl.value || '').trim();
    var bucket = (W.$id('wzS3Bucket').value || '').trim();
    if (!tok) return W.note(noteEl, 'bad', '先把 Cloudflare API Token 粘进来。');
    if (!bucket) return W.note(noteEl, 'bad', '先填个桶名（3~64 位小写字母/数字/短横线，例如 manga）。');
    W.busy(true, btn, '准备中…');
    W.note(noteEl, '', '');
    try {
      var r = await post('/api/store/provision',
        { provider: 'r2', token: tok, bucket: bucket, verify: true });
      if (!r || r.ok === false) {
        var bad = '✗ ' + esc((r && r.error) || '失败了，原因没拿到');
        /* 后端碰到确认过的错误码会带 url（例如 10042「账号还没开通 R2」）——
           把「去开通」直接摆出来，别让人对着 Cloudflare 的英文原文自己猜下一步。 */
        if (r && r.url) {
          bad += '<br><a class="wz-link" href="' + esc(r.url) + '" target="_blank" rel="noopener">'
            + '打开 R2 控制台 ↗</a>';
        }
        W.note(noteEl, 'bad', bad);
        return;
      }
      W.$id('wzS3Acct').value = r.accountId || '';
      W.$id('wzS3Bucket').value = r.bucket || bucket;
      if (r.publicBase) W.$id('wzS3Public').value = r.publicBase;
      var head = (r.created ? '桶建好了' : '桶已经有了，直接用') + ' · 账号 ' + esc(r.accountName || r.accountId);
      if (r.publicBase) head += ' · 公开地址已填好';
 /*：后端刚用这把 Token 真写了一个对象、又从公开地址读回来。
         读写都通 = 这条库现在就能用，**不需要 S3 密钥**（那对钥匙 Cloudflare 没给接口建）。
         「对啊，能一步搞定就改！」 */
      if (r.verifyOk) {
        S3_CF = { token: tok, account: r.accountId || '' };
        W.note(noteEl, 'ok', head + '<br><span class="wz-sub">已经用这把 Token 真写了一次、'
          + '又从公开地址读回来 —— 读写都通，不需要再建 S3 密钥。正在保存…</span>');
        s3Line('wait', '桶 ' + esc(r.bucket || bucket) + ' · 读写已验证，正在保存');
        if (tokEl) tokEl.value = '';
        setTimeout(function () { s3Save(btn, true); }, 520);
        return;
      }
 /*：S3 密钥**建不了**——Cloudflare 没有这个接口（实测 404 / 10015）。
         所以这里不再假装失败，而是把它写成"最后一步"，一句话说清点什么、粘什么。 */
      var tail = '<span class="wz-sub">最后一步（Cloudflare 只给了控制台入口，没有接口）：'
        + '<a href="' + esc(r.tokensUrl || '') + '" target="_blank" rel="noopener">打开 Manage R2 API Tokens ↗</a>'
        + ' → <b>Create API Token</b> → 权限 <b>Object Read &amp; Write</b>、只给这个桶'
        + ' → 建完把 <b>Access Key ID（32 位）</b>和 <b>Secret（64 位）</b>粘到下面「手动填写」。</span>';
      if (r.verifyOk === false) {
        tail = '<span class="wz-sub">想用这把 Token 直接读写没成（' + esc(r.verifyWhy || '原因没拿到')
          + '），所以还得手填两把密钥。</span><br>' + tail;
      }
      if (!r.publicBase) {
        tail = '<span class="wz-sub">公开地址没能自动开（' + esc(r.publicHow || '原因没拿到')
          + '）：<a href="' + esc(r.bucketUrl || '') + '" target="_blank" rel="noopener">打开桶设置 ↗</a>'
          + ' 里点 Enable，把 <code>pub-xxx.r2.dev</code> 填进「公开地址」。<br>' + tail + '</span>';
      }
      W.note(noteEl, r.publicBase ? 'ok' : 'warn', head + '<br>' + tail);
      /* 桶建完就差两把密钥 —— 抽屉不摊开的话，上面那句"粘到下面"下面根本没有东西。
         顺手把光标放进 Access Key ID：下一步就是粘它。 */
      s3Line('wait', '桶 ' + esc(r.bucket || bucket) + (r.publicBase ? ' · 公开地址已填好' : ' · 公开地址还没开'));
      s3MoreOpen();
      if (W.$id('wzS3Ak')) W.$id('wzS3Ak').focus();   // 下一步就是粘密钥，光标直接放那儿
      if (tokEl) tokEl.value = '';        // 用完就清，别让令牌停在页面上
    } catch (e) {
      W.note(noteEl, 'bad', '✗ ' + esc((e && e.message) || e));
    } finally {
      W.busy(false, btn);
    }
  }

  /** R2 的 API 令牌页（知道账号 ID 就直达，不知道就回 R2 首页）。 */
  function r2TokensUrl() {
    var acc = (W.$id('wzS3Acct').value || '').trim();
    return acc ? 'https://dash.cloudflare.com/' + encodeURIComponent(acc) + '/r2/api-tokens'
               : 'https://dash.cloudflare.com/?to=/:account/r2/api-tokens';
  }

  /** 密钥形状自查。**只查 R2** —— 它的两把密钥长度是固定的（AK 32 / Secret 64）；
   *  B2 的 keyID / applicationKey 长度没个准，不瞎判。
   *
   *  为什么要在前端先拦：后端的原话是
   *  `列目录失败（HTTP 400）：InvalidArgument: Credential access key has length 53,
   *   should be 32`（把 API Token 粘进了 Access Key ID）。
   *  这句话信息量是够的，但没人看得懂"53 应该是 32"到底指哪个框。 */
  function s3KeyShape(row) {
    if (s3Vendor() !== 'r2') return '';
    var ak = String(row.accessKey || ''), sk = String(row.secretKey || '');
    var link = ' <a class="wz-link" href="' + esc(r2TokensUrl()) + '" target="_blank" rel="noopener">'
      + '打开 R2 API 令牌 ↗</a>';
    if (ak && ak.length !== 32) {
      return '✗ Access Key ID 应该是 <b>32 位</b>，你填的是 ' + ak.length
        + ' 位 —— 这多半是上面那个 API Token。'
        + '<br><span class="wz-sub">填了上面的 API Token 的话，这两格<b>留空</b>就行，'
        + '程序会自己推（AK = Token id、Secret = sha256(Token)）。'
        + '只有 B2 / MinIO 这类非 R2 的桶才要手填。' + link + '</span>';
    }
    if (sk && sk.length !== 64) {
      return '✗ Secret Access Key 应该是 <b>64 位</b>，你填的是 ' + sk.length + ' 位。'
        + '<br><span class="wz-sub">它只在创建时显示一次；粘错了就回 R2 重新建一对。'
        + link + '</span>';
    }
    return '';
  }

  /** 存进配置 → 立刻探一次。advance=true 时绿了才进下一步，
   *  没绿就停在原地并把原因写清楚（**不许"存上了就当配好了"**）。 */
  async function s3Save(btn, advance) {
    var box = W.$id('wzS3Note');
    var v0 = s3Vendor();
    var row = s3Build();
    var miss = [];
    if (row.provider === 's3' && !/^https:\/\/[^./]+\./.test(row.endpoint)) miss.push('账户 ID');
    if (!row.bucket) miss.push('桶名');
    if (!row.publicBase) miss.push('公开地址');
    if (miss.length) { W.note(box, 'bad', '还差：' + miss.join('、')); s3MoreOpen(); return; }
    /* 形状先自己看一眼：R2 两把密钥的长度是固定的（32 / 64）。
       粘错东西时后端只会回一句 "Credential access key has length 53, should be 32"，
       容易看不懂（把 API Token 粘进了 Access Key ID）。 */
    var shape = S3_CF.token ? '' : s3KeyShape(row);   // 走 API Token 那条路就不用密钥
    if (shape) { W.note(box, 'bad', shape); s3MoreOpen(); return; }

    W.busy(true, btn, advance ? '保存中…' : '测试中…');
    try {
      var d = await api('/api/channels');
      var list = (d && d.channels) || [];
      var old = null;
      for (var i = 0; i < list.length; i++) if (list[i].key === row.key) old = list[i];
      // 密钥留空 = 沿用已存的那份（后端认打码值，原样送回去就行）
      if (old) {
        if (!row.accessKey) row.accessKey = old.accessKey || '';
        if (!row.secretKey) row.secretKey = old.secretKey || '';
        if (!row.bucket) row.bucket = old.bucket || '';
        if (!row.publicBase) row.publicBase = old.publicBase || '';
      }
      if (!S3_CF.token && (!row.accessKey || !row.secretKey)) {
        W.busy(false, btn);
        W.note(box, 'bad', '两把密钥都要填（' + W.$id('wzS3AkLabel').textContent + ' / '
          + W.$id('wzS3SkLabel').textContent + '）');
        s3MoreOpen();                     // 缺的就是抽屉里那两格，别让人对着"都要填"找不着
        return;
      }
      var next = list.filter(function (c) { return c.key !== row.key; });
      next.push(row);
      var res = await post('/api/channels', {
        channels: next,
        channelRules: (d && d.channelRules) || {},
        // 没有别的库时，这个就是默认库（不然上传时没地方去）
        defaultKey: (d && d.defaultKey) || row.key,
      });
      if (res && res.ok === false) {
        W.busy(false, btn);
        W.note(box, 'bad', '保存失败：' + (res.error || '未知原因'));
        return;
      }
      var p = await post('/api/store/probe', { key: row.key });
      if (p && p.ok) {
        var info = p.info || {};
        W.S.ok.s3 = true;
        W.note(box, 'ok', '✅ 连上了：桶 ' + esc(info.bucket || row.bucket)
          + ' · 出图 ' + esc(info.publicBase || row.publicBase));
        s3Line('ok', '连上了：桶 ' + esc(info.bucket || row.bucket)
          + ' · 出图 ' + esc(info.publicBase || row.publicBase));
        if (window.MHSYNC && typeof MHSYNC.connectSync === 'function') {
          MHSYNC.connectSync({ target: 's3:' + row.key, mode: 'auto', toast: true });
        }
        W.rail();
        if (advance) setTimeout(function () { W.finish(null); }, 520);
      } else {
        W.note(box, 'bad', '存上了，但连不通：' + esc((p && p.error) || '未知原因')
          + '<br><span class="wz-sub">密钥只显示一次，最容易错的是 Secret；'
          + '公开地址末尾要带 /，桶要是公开可读。</span>');
        s3Line('bad', '连不通：' + esc((p && p.error) || '未知原因'));
      }
    } catch (e) {
      W.note(box, 'bad', '出错了：' + esc((e && e.message) || e));
    } finally {
      W.busy(false, btn);
    }
  }

  return { s3LastV: s3LastV, s3Slot: s3Slot, s3Open: s3Open, s3AutoOpened: s3AutoOpened, S3_CF: S3_CF, s3Vendor: s3Vendor, s3Kind: s3Kind, s3Line: s3Line, s3MoreOpen: s3MoreOpen, s3SyncSeq: s3SyncSeq, s3Sync: s3Sync, S3_DOC: S3_DOC, s3Doc: s3Doc, s3Fill: s3Fill, s3Build: s3Build, s3Auto: s3Auto, r2TokensUrl: r2TokensUrl, s3KeyShape: s3KeyShape, s3Save: s3Save };
};
