/* 地球秘境 · 在线体验统一身份引导与专业版弹窗
   仅在服务端以 DEMO_MODE=1 启动时（window.__DEMO_SERVER__=1）启用；课堂名单模式完全零干扰。
   - 访客身份（g_ 前缀）：存 sessionStorage.ZZ_GUEST + localStorage.ZZ_IDENTITY。
     跨页跳转沿用同一当次身份；手动刷新（reload）或关闭标签重开时申请全新访客身份（进度从 0 开始），
     且服务端从不将 g_ 进度落盘。
   - 专业版身份（p_ 前缀）：localStorage.ZZ_IDENTITY 长期持有，刷新不清零；换设备在弹窗输入同一激活码找回。
*/
(function () {
  if (!window.__DEMO_SERVER__) return;
  var LS_KEY = 'ZZ_IDENTITY', SS_KEY = 'ZZ_GUEST', FRESH_KEY = 'ZZ_GUEST_FRESH';

  function getLS() { try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { return null; } }
  function isProObj(o) { return !!(o && o.sid && o.tk && String(o.sid).indexOf('p_') === 0); }

  var ls = getLS();
  if (isProObj(ls)) {
    window.__PRO_SID__ = ls.sid;
  } else {
    var navType = 'navigate';
    try { var ne = performance.getEntriesByType('navigation'); if (ne && ne[0] && ne[0].type) navType = ne[0].type; } catch (e) {}
    var ss = null;
    try { ss = sessionStorage.getItem(SS_KEY); } catch (e) {}
    var fresh = false;
    try { fresh = sessionStorage.getItem(FRESH_KEY) === '1'; sessionStorage.removeItem(FRESH_KEY); } catch (e) {}

    if (ss && (fresh || navType !== 'reload')) {
      try { localStorage.setItem(LS_KEY, ss); } catch (e) {}
    } else {
      /* 首次进入 / 手动刷新 / 关闭重开：申请全新访客身份并自动重载一次（由 fresh 标记防死循环） */
      try { localStorage.removeItem(LS_KEY); } catch (e) {}
      try { sessionStorage.removeItem(SS_KEY); } catch (e) {}
      try {
        document.open();
        document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>正在进入体验</title></head><body style="margin:0;font-family:sans-serif;background:#f6f5f1;display:flex;align-items:center;justify-content:center;height:100vh;color:#46596C"><div>正在进入地球秘境免费体验，请稍候…</div></body></html>');
        document.close();
      } catch (e) {}
      fetch('/api/auth/guest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function (r) { return r.json(); })
        .then(function (g) {
          if (g && g.ok && g.sid && g.tk) {
            var payload = JSON.stringify({ sid: g.sid, name: g.name || '体验访客', tk: g.tk, guest: true });
            try {
              sessionStorage.setItem(SS_KEY, payload);
              localStorage.setItem(LS_KEY, payload);
              sessionStorage.setItem(FRESH_KEY, '1');
            } catch (e) {}
            location.reload();
          } else {
            document.body.innerHTML = '<div style="padding:40px;text-align:center">体验服务暂时不可用，请稍后刷新重试。</div>';
          }
        })
        .catch(function () {
          try { document.body.innerHTML = '<div style="padding:40px;text-align:center">网络异常，请刷新重试。</div>'; } catch (e) {}
        });
      return; /* 当前文档已被替换，后续注入不再执行（重载后再走） */
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function injectUI() {
    if (document.getElementById('mjProBanner')) return;
    /* 管理页/教师页不注入，避免干扰后台 */
    var path = location.pathname;
    if (path.indexOf('/admin') === 0 || path.indexOf('/parent') === 0 || path.indexOf('/content') === 0 || path.indexOf('/lti-') === 0) return;

    var cur = getLS();
    var pro = isProObj(cur);
    var banner = document.createElement('div');
    banner.id = 'mjProBanner';
    banner.style.cssText = pro
      ? 'padding:8px 14px;background:#ecfdf3;border-bottom:1px solid #a8e6bf;color:#1d6b3a;font-size:13px;display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between;position:relative;z-index:50'
      : 'padding:8px 14px;background:#fff8e6;border-bottom:1px solid #f0d48a;color:#7a5200;font-size:13px;display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between;position:relative;z-index:50';
    var untilTxt = pro ? (cur.planUntil ? '（有效期至 ' + new Date(cur.planUntil).toLocaleDateString('zh-CN') + '）' : '（永久有效）') : '';
    var nickTxt = pro && cur.name && cur.name !== '专业版学员' ? ' · ' + esc(cur.name) : '';
    banner.innerHTML = pro
      ? '<span><b>专业版</b>' + nickTxt + ' · 学习进度已云端保存' + untilTxt + '，换设备输入激活码即可找回。</span><button id="mjProOpenBtn" style="border:1px solid #16a34a;background:#fff;color:#15803d;border-radius:7px;padding:3px 10px;font-size:12px;cursor:pointer">管理专业版 / 改昵称</button>'
      : '<span><b>免费体验模式</b> · 课时、测试、学习中心全部开放，但进度不保存（刷新或关闭页面即清零）。</span><button id="mjProOpenBtn" style="border:none;background:#d97706;color:#fff;border-radius:7px;padding:4px 11px;font-size:12px;font-weight:600;cursor:pointer">开通专业版保存进度</button>';
    document.body.insertBefore(banner, document.body.firstChild);

    var modal = document.createElement('div');
    modal.id = 'mjProModal';
    modal.style.cssText = 'display:none;position:fixed;inset:0;background:rgba(25,32,40,.55);z-index:99999;overflow-y:auto;padding:24px 12px';
    modal.innerHTML = '<div style="max-width:680px;margin:10px auto;background:#fff;border-radius:16px;padding:22px 24px;box-shadow:0 20px 50px rgba(0,0,0,.25);color:#2b2f33;font-family:sans-serif">' +
      '<div style="display:flex;align-items:center;justify-content:space-between"><h2 style="margin:0;font-size:20px">专业版 · 云端保存进度</h2>' +
      '<button id="mjProClose" style="border:1px solid #ddd;background:#f7f7f7;border-radius:8px;padding:5px 12px;cursor:pointer">关闭 ✕</button></div>' +
      '<div id="mjProBody" style="margin-top:12px;font-size:14px;line-height:1.65"></div></div>';
    document.body.appendChild(modal);

    document.getElementById('mjProOpenBtn').onclick = openModal;
    document.getElementById('mjProClose').onclick = closeModal;
    modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
    window.__mjOpenPro = openModal; /* 供页面内「改昵称」等按钮调用 */
  }

  function closeModal() { var m = document.getElementById('mjProModal'); if (m) m.style.display = 'none'; }
  function openModal() {
    var m = document.getElementById('mjProModal');
    if (!m) return;
    m.style.display = 'block';
    renderModal();
  }

  function renderModal() {
    var body = document.getElementById('mjProBody');
    var cur = getLS();
    if (isProObj(cur)) {
      var until = cur.planUntil ? '（有效期至 ' + new Date(cur.planUntil).toLocaleDateString('zh-CN') + '）' : '（永久有效）';
      body.innerHTML = '<p>当前已开通<b style="color:#16a34a">专业版</b>' + until + '，所有闯关、测试、复习进度自动保存到云端。</p>' +
        '<div style="background:#f7f8f7;border-radius:10px;padding:12px 14px;margin-bottom:12px">' +
        '<div style="font-weight:600;margin-bottom:6px">我的昵称（老师后台看到的学习记录名）</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap"><input id="mjNickInput" maxlength="16" value="' + esc(cur.name === '专业版学员' ? '' : (cur.name || '')) + '" placeholder="例如 地理小达人（最多 16 字）" style="flex:1;min-width:180px;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px">' +
        '<button id="mjNickSave" style="border:none;background:#16a34a;color:#fff;font-weight:600;border-radius:8px;padding:8px 16px;cursor:pointer">保存昵称</button></div>' +
        '<div id="mjNickMsg" style="font-size:12.5px;min-height:18px;margin-top:4px"></div></div>' +
        '<div style="background:#f7f8f7;border-radius:10px;padding:12px 14px;margin-bottom:12px"><b>换电脑 / 换手机学习：</b><br>在另一台设备打开本站，点击页面顶部的「管理专业版 / 开通专业版」，输入你的同一个激活码即可恢复全部云端进度。请务必保存好激活码。</div>' +
        '<button id="mjProQuit" style="border:1px solid #ccc;background:#fff;border-radius:8px;padding:8px 14px;cursor:pointer">退出当前专业版（回免费体验）</button>';
      document.getElementById('mjNickSave').onclick = function () {
        var nm = document.getElementById('mjNickInput').value.trim();
        var msgEl = document.getElementById('mjNickMsg');
        msgEl.style.color = '#dc2626'; msgEl.textContent = '';
        if (!nm) { msgEl.textContent = '请输入昵称（1~16 个字）'; return; }
        fetch('/api/pro/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: cur.sid, tk: cur.tk, name: nm }) })
          .then(function (r) { return r.json(); })
          .then(function (r) {
            if (!r || !r.ok) { msgEl.textContent = (r && (r.err || r.error)) || '保存失败，请重试'; return; }
            var nxt = Object.assign({}, cur, { name: r.name });
            try { localStorage.setItem('ZZ_IDENTITY', JSON.stringify(nxt)); } catch (e) {}
            msgEl.style.color = '#16a34a'; msgEl.textContent = '昵称已保存：' + r.name;
            var bn = document.querySelector('#mjProBanner span'); if (bn) bn.innerHTML = '<b>专业版</b> · ' + esc(r.name) + ' · 学习进度已云端保存' + (cur.planUntil ? '（有效期至 ' + new Date(cur.planUntil).toLocaleDateString('zh-CN') + '）' : '（永久有效）') + '，换设备输入激活码即可找回。';
            setTimeout(function () { location.reload(); }, 700);
          }).catch(function (e) { msgEl.textContent = '网络异常：' + e.message; });
      };
      document.getElementById('mjProQuit').onclick = function () {
        try { localStorage.removeItem('ZZ_IDENTITY'); sessionStorage.removeItem('ZZ_GUEST'); } catch (e) {}
        location.href = '/';
      };
      return;
    }
    fetch('/api/pro/info').then(function (r) { return r.json(); }).then(function (info) {
      var contact = info.contact ? '<p style="margin:4px 0;font-size:13.5px">微信号：<b>' + esc(info.contact) + '</b></p>' : '';
      var contactQr = '<div style="border:1px dashed #cbd5e1;border-radius:10px;background:#f8fafc;text-align:center;padding:10px;margin-top:8px"><img src="' + esc(info.contactQr || '/pay/contact_qr.png') + '" alt="老师微信二维码" style="max-width:170px;width:100%;display:block;margin:0 auto" onerror="this.parentNode.style.display=\'none\'"><div style="font-size:12px;color:#64748b;margin-top:4px">扫码添加老师微信领激活码</div></div>';
      body.innerHTML =
        '<table style="width:100%;border-collapse:collapse;font-size:13.5px;margin-bottom:14px">' +
        '<tr style="background:#f4f5f6"><th style="border:1px solid #e3e5e8;padding:8px;text-align:left">权益</th><th style="border:1px solid #e3e5e8;padding:8px">免费体验版</th><th style="border:1px solid #e3e5e8;padding:8px">专业版</th></tr>' +
        '<tr><td style="border:1px solid #e3e5e8;padding:8px">21 课时五关闯关 · 单元/期末测试</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">✓ 全部开放</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">✓ 全部开放</td></tr>' +
        '<tr><td style="border:1px solid #e3e5e8;padding:8px">学习中心 · 自适应 · 图表专项</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">✓ 全部开放</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">✓ 全部开放</td></tr>' +
        '<tr><td style="border:1px solid #e3e5e8;padding:8px"><b>进度是否保存</b></td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center;color:#b45309"><b>不保存</b>（刷新即清零）</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center;color:#16a34a"><b>云端长期保存</b></td></tr>' +
        '<tr><td style="border:1px solid #e3e5e8;padding:8px"><b>换设备继续学习</b></td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">✗ 不支持</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">✓ 输激活码找回</td></tr>' +
        '<tr><td style="border:1px solid #e3e5e8;padding:8px"><b>费用</b></td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center">¥0</td><td style="border:1px solid #e3e5e8;padding:8px;text-align:center"><b>' + esc(info.price || '99 元 / 永久使用') + '</b></td></tr></table>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:16px">' +
        '<div><div style="border:1px dashed #cbd5e1;border-radius:10px;background:#f8fafc;text-align:center;padding:12px;margin-bottom:8px">' +
        '<img src="' + esc(info.payQr || '/pay/pay_qr.png') + '" alt="微信收款码" style="max-width:190px;width:100%;display:block;margin:0 auto" onerror="this.style.display=\'none\';document.getElementById(\'mjPayMiss\').style.display=\'block\'">' +
        '<div id="mjPayMiss" style="display:none;padding:26px 4px;font-size:12px;color:#94a3b8">收款码待上传<br>请放置 public/pay/pay_qr.png</div></div>' + contact + contactQr +
        '<p style="font-size:12.5px;color:#64748b;margin:4px 0">① 微信扫码支付 ' + esc(info.price || '') + '<br>② 加老师微信发付款截图，领取激活码<br>③ 在右侧输入激活码开通</p></div>' +
        '<div><label style="font-size:13px;font-weight:600">激活码（开通 / 找回通用）</label>' +
        '<input id="mjCodeInput" placeholder="MJ-XXXX-XXXX-XXXX" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:9px;margin:6px 0 8px;text-transform:uppercase;font-size:15px;letter-spacing:1px">' +
        '<div id="mjCodeErr" style="color:#dc2626;font-size:12.5px;min-height:20px"></div>' +
        '<button id="mjRedeemBtn" style="width:100%;border:none;background:#d97706;color:#fff;font-weight:600;padding:11px;border-radius:9px;cursor:pointer;font-size:14px">开通 / 找回专业版</button>' +
        '<p style="font-size:12.5px;color:#64748b;margin-top:10px">• 首次输入：开通新档案，<b>本次做题进度自动带入云端</b>。<br>• 以后再次输入：直接恢复该码对应的云端进度。</p></div></div>';
      document.getElementById('mjRedeemBtn').onclick = function () {
        var code = document.getElementById('mjCodeInput').value.trim().toUpperCase();
        if (!code) { document.getElementById('mjCodeErr').textContent = '请输入激活码'; return; }
        var guest = getLS();
        document.getElementById('mjRedeemBtn').disabled = true;
        document.getElementById('mjCodeErr').textContent = '';
        fetch('/api/pro/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: code, guestSid: guest && String(guest.sid).indexOf('g_') === 0 ? guest.sid : '', guestTk: guest && String(guest.sid).indexOf('g_') === 0 ? guest.tk : '' }),
        }).then(function (r) { return r.json(); }).then(function (r) {
          document.getElementById('mjRedeemBtn').disabled = false;
          if (!r || !r.ok) { document.getElementById('mjCodeErr').textContent = (r && r.err) || '激活失败'; return; }
          var payload = { sid: r.sid, name: r.name, cls: r.cls || '专业版', tk: r.tk, pro: true, planUntil: r.planUntil };
          try {
            localStorage.setItem(LS_KEY, JSON.stringify(payload));
            sessionStorage.removeItem(SS_KEY);
          } catch (e) {}
          alert(r.message || '已开通专业版，进度已保存到云端');
          location.reload();
        }).catch(function (e) {
          document.getElementById('mjRedeemBtn').disabled = false;
          document.getElementById('mjCodeErr').textContent = '网络异常：' + e.message;
        });
      };
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectUI);
  else injectUI();
})();
