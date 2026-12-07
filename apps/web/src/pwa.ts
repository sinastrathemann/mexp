import { withBasePath } from "./base-path";

/**
 * Macht mEXP als App installierbar („Zum Home-Bildschirm“ auf dem iPhone).
 *
 * Die Links werden zur Laufzeit gesetzt, weil die App unter dem Hub-Präfix
 * (/<slug>/) läuft und index.html bei tiefen Routen (/<slug>/events/evt-1)
 * ausgeliefert wird: relative hrefs im HTML würden dort falsch auflösen.
 * BASE_PATH kennt den echten Einhängepunkt (siehe base-path.ts).
 *
 * `crossorigin="use-credentials"`: Browser laden das Manifest sonst ohne
 * Cookies – hinter dem SSO-Proxy des Hubs käme dann eine Login-Weiterleitung
 * statt des Manifests zurück.
 */
export function installPwaLinks(doc: Document = document): void {
  addLink(doc, {
    rel: "manifest",
    href: withBasePath("/manifest.webmanifest"),
    crossOrigin: "use-credentials",
  });
  addLink(doc, { rel: "apple-touch-icon", href: withBasePath("/apple-touch-icon.png") });
  addLink(doc, { rel: "icon", href: withBasePath("/icon-192.png") });
}

function addLink(doc: Document, attrs: { rel: string; href: string; crossOrigin?: string }): void {
  if (doc.head.querySelector(`link[rel="${attrs.rel}"]`)) return;
  const link = doc.createElement("link");
  link.rel = attrs.rel;
  link.href = attrs.href;
  if (attrs.crossOrigin) link.crossOrigin = attrs.crossOrigin;
  doc.head.appendChild(link);
}
