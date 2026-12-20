/* 界面版本切换：新版（ui-skills / Ember-Slate）与经典版。所有页面共用。 */
(function () {
  var KEY = 'cforum-ui-version';
  var root = document.documentElement;

  function read() {
    try { return localStorage.getItem(KEY) === 'classic' ? 'classic' : 'new'; } catch (e) { return 'new'; }
  }

  function apply(v) {
    if (root.getAttribute('data-ui-version') !== v) root.setAttribute('data-ui-version', v);
    var list = document.querySelectorAll('[data-ui-ver]');
    for (var i = 0; i < list.length; i++) {
      var on = list[i].getAttribute('data-ui-ver') === v;
      list[i].classList.toggle('on', on);
      list[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function setVersion(v) {
    v = v === 'classic' ? 'classic' : 'new';
    try { localStorage.setItem(KEY, v); } catch (e) {}
    apply(v);
  }

  function addSwitch() {
    if (document.querySelector('.cf-ui-ver')) return;
    var themeSeg = document.getElementById('themeSeg');
    if (!themeSeg) return;
    var buttons = '<button type="button" data-ui-ver="new">新版</button><button type="button" data-ui-ver="classic">经典版</button>';
    var popLine = themeSeg.closest ? themeSeg.closest('.pop-line') : null;
    if (popLine && popLine.parentNode) {
      var row = document.createElement('div');
      row.className = 'pop-line cf-ui-ver';
      row.innerHTML = '<span>界面风格</span><div class="mini-seg" role="group" aria-label="界面风格">' + buttons + '</div>';
      popLine.parentNode.insertBefore(row, popLine.nextSibling);
      return;
    }
    var sec = themeSeg.closest ? themeSeg.closest('.sheet-sec') : null;
    if (sec && sec.parentNode) {
      var row2 = document.createElement('div');
      row2.className = 'sheet-sec cf-ui-ver';
      row2.innerHTML = '<div class="sheet-label">界面风格</div><div class="seg" role="group" aria-label="界面风格">' + buttons + '</div>';
      sec.parentNode.insertBefore(row2, sec.nextSibling);
    }
  }

  function init() {
    addSwitch();
    apply(read());
    bindBack();
  }

  /* 页面级「返回」：优先回到上一页；没有站内历史时回退到链接原地址 */
  function bindBack() {
    var links = document.querySelectorAll('a.back');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      if (a.getAttribute('data-cf-back') === '1') continue;
      a.setAttribute('data-cf-back', '1');
      a.addEventListener('click', function (e) {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        var ref = '';
        try { ref = document.referrer || ''; } catch (err) {}
        var sameOriginPrev = false;
        if (ref) {
          try {
            var u = new URL(ref, location.href);
            sameOriginPrev = u.origin === location.origin && u.href !== location.href;
          } catch (err) {}
        }
        if (sameOriginPrev || window.history.length > 1) {
          e.preventDefault();
          window.history.back();
        }
      });
    }
  }

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-ui-ver]') : null;
    if (btn) setVersion(btn.getAttribute('data-ui-ver'));
  });

  window.addEventListener('storage', function (e) {
    if (e.key === KEY) apply(read());
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();