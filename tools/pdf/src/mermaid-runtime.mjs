// Mermaid 浏览器运行时：仅负责初始化与执行，不引用任何 CDN。
// mermaid 浏览器包由构建时复制到输出目录，并通过相对路径的 script 标签先行加载。

/**
 * 可注入页面的 mermaid 初始化脚本。
 * - startOnLoad 为 false，由 load 事件显式调用 mermaid.run()。
 * - 渲染成功后给 <body> 写入 data-mermaid-done="1"。
 * - 失败时给 <body> 写入 data-mermaid-error 及错误信息。
 * @type {string}
 */
export const MERMAID_RUNTIME = `<script>
(function () {
  function reportError(error) {
    var body = document.body;
    if (!body) return;
    var message = error && error.message ? error.message : String(error);
    body.setAttribute('data-mermaid-error', message);
  }

  if (typeof mermaid === 'undefined') {
    // 此时脚本位于 <head>，document.body 尚未创建；推迟到 DOMContentLoaded
    // 再写错误属性，避免打印阶段空等到超时。
    window.addEventListener('DOMContentLoaded', function () {
      reportError(new Error('mermaid 浏览器包未加载'));
    });
    return;
  }

  mermaid.initialize({ startOnLoad: false, theme: 'default' });

  window.addEventListener('load', function () {
    mermaid.run().then(function () {
      document.body.setAttribute('data-mermaid-done', '1');
    }).catch(reportError);
  });
})();
</script>`;
