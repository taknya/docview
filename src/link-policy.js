const LINKS = 'a[href], area[href]';
const originalAttributes = new WeakMap();

function isExternalHttp(href, base, origin) {
  if (href === null) return false;
  try {
    const url = new URL(href, base);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin;
  } catch {
    return false;
  }
}

export function applyLinkTarget(link, base, origin) {
  if (isExternalHttp(link.getAttribute('href'), base, origin)) {
    if (!originalAttributes.has(link)) {
      originalAttributes.set(link, {
        target: link.getAttribute('target'),
        rel: link.getAttribute('rel'),
      });
    }
    link.setAttribute('target', '_blank');
    const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    const tokens = new Set(rel.filter((token) => token && token !== 'opener'));
    tokens.add('noopener');
    tokens.add('noreferrer');
    link.setAttribute('rel', [...tokens].join(' '));
  } else if (originalAttributes.has(link)) {
    // 動的にリンク先が変わって内部に戻ったら、資料が指定した属性へ戻す。
    const original = originalAttributes.get(link);
    for (const [name, value] of Object.entries(original)) {
      if (value === null) link.removeAttribute(name);
      else link.setAttribute(name, value);
    }
    originalAttributes.delete(link);
  }
}

export function watchLinks(doc) {
  const origin = doc.location.origin;
  let base = doc.baseURI;
  const update = (link) => applyLinkTarget(link, base, origin);
  const updateAll = () => doc.querySelectorAll(LINKS).forEach(update);
  updateAll();
  // 帯の関係リンクや資料のスクリプトが後から追加・更新するリンクにも適用する。
  new MutationObserver((mutations) => {
    if (base !== doc.baseURI) {
      base = doc.baseURI;
      updateAll();
    }
    for (const mutation of mutations) {
      if (mutation.type === 'attributes' && mutation.target.matches('a, area')) {
        update(mutation.target);
      }
      for (const node of mutation.addedNodes) {
        if (node.matches?.(LINKS)) update(node);
        node.querySelectorAll?.(LINKS).forEach(update);
      }
    }
  }).observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
}
