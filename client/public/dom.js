// Small helpers shared by the tabs.
const keys = new URLSearchParams(location.hash.slice(1));
export const controlKey = keys.get("control") ?? "";

// crypto.randomUUID isn't available on plain http pages.
export const createId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export function el(tag, attributes = {}, ...children) {
  const node = tag.startsWith("svg:")
    ? document.createElementNS("http://www.w3.org/2000/svg", tag.slice(4))
    : document.createElement(tag);
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, value);
  node.append(...children);
  return node;
}

// Writing only what changed keeps screen readers quiet and text selectable.
export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

export function api(path, parameters = {}) {
  const query = new URLSearchParams(parameters);
  if (keys.has("key")) query.set("key", keys.get("key"));
  return `/api/${path}?${query}`;
}

/** Keeps one view per item, creating and removing them as the list changes. */
export function createList(container, build) {
  const views = new Map();
  return (items, name) => {
    const names = new Set(items.map(name));
    for (const [existing, view] of views)
      if (!names.has(existing)) {
        view.remove?.();
        view.node.remove();
        views.delete(existing);
      }
    items.forEach((item, index) => {
      let view = views.get(name(item));
      if (!view) {
        view = build(item);
        views.set(name(item), view);
      }
      if (container.children[index] !== view.node)
        container.insertBefore(view.node, container.children[index] ?? null);
      view.update?.(item);
    });
  };
}
