'use strict';
// ── 表单可访问性：为 .field 内的可见标签与控件建立标签关联 ──
function labelizeFields() {
  document.querySelectorAll('.field').forEach(function (field) {
    var labels = Array.prototype.slice.call(field.children).filter(function (el) {
      return el.tagName === 'LABEL' && !el.classList.contains('inline-check');
    });
    if (!labels.length) return;
    var base = labels[0].textContent.replace(/\s+/g, ' ').replace(/\*/g, '').trim();
    if (!base) return;
    var ctrls = Array.prototype.slice.call(field.querySelectorAll('input,select,textarea')).filter(function (c) {
      return c.type !== 'checkbox' && c.type !== 'radio' && c.type !== 'hidden' && !c.closest('.inline-check');
    });
    if (!ctrls.length) return;
    ctrls.forEach(function (c, i) {
      if (c.getAttribute('aria-label') || c.getAttribute('aria-labelledby')) return;
      if (ctrls.length === 1 && labels[0].tagName === 'LABEL' && c.id) {
        labels[0].setAttribute('for', c.id);
        return;
      }
      var extra = ctrls.length > 1 ? '（' + (c.getAttribute('title') || ('第 ' + (i + 1) + ' 项')) + '）' : '';
      c.setAttribute('aria-label', base + extra);
    });
  });
}

