/**
 * AfriBot — garde d'URL sortante (anti-SSRF de premier niveau).
 *
 * Les URL d'images produits ne sont pas téléchargées par AfriBot : elles sont
 * transmises à Evolution API / Meta qui les récupèrent. Une URL pointant vers
 * le réseau interne (Docker, métadonnées cloud, localhost) ferait donc requêter
 * ces services à la place de l'attaquant. On n'accepte que du HTTPS public.
 *
 * Limite connue : le filtre porte sur le NOM d'hôte / l'IP littérale. Un nom
 * DNS public qui résout vers une IP privée (DNS rebinding) n'est pas détecté
 * ici — il faut alors un filtre réseau côté Evolution API.
 */

const FORBIDDEN_HOST_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp'];

/** Vrai si `host` est une IPv4 littérale privée, loopback, link-local ou réservée. */
function isPrivateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some(n => n > 255)) return true; // IP invalide → refus
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local + métadonnées cloud
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224 // multicast + réservé
  );
}

/** Vrai si `host` (sans crochets) est une IPv6 littérale loopback / privée / link-local. */
function isPrivateIPv6(host: string): boolean {
  if (!host.includes(':')) return false;
  const h = host.toLowerCase();
  if (h === '::' || h === '::1') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(h)) return true; // link-local fe80::/10
  const embedded = embeddedIPv4(h);
  return embedded !== null && isPrivateIPv4(embedded);
}

/**
 * IPv4 embarquée dans une IPv6 : mappée (::ffff:a.b.c.d), compatible (::a.b.c.d)
 * ou NAT64 (64:ff9b::a.b.c.d). `new URL()` normalise ces adresses en hexadécimal
 * (« [::ffff:7f00:1] » pour 127.0.0.1) : on gère donc les deux notations.
 */
function embeddedIPv4(h: string): string | null {
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * Vrai si `value` est une URL HTTPS publique : pas d'identifiants intégrés,
 * pas de port non standard, pas d'hôte interne (localhost, IP privée, *.local…).
 */
export function isSafePublicHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.port !== '' && url.port !== '443') return false;

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '' || host === 'localhost') return false;
  if (FORBIDDEN_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return false;
  if (isPrivateIPv4(host) || isPrivateIPv6(host)) return false;
  // Nom sans point (« evolution », « afribot_evolution ») = hôte du réseau Docker interne
  if (!host.includes('.') && !host.includes(':')) return false;
  return true;
}
