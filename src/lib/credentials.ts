import credentialPatterns from "./credential-patterns.json";

const credentials = new RegExp(credentialPatterns.join("|"), "gi");

export function redactContext(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[私钥已隐藏]",
    )
    .replace(credentials, "[凭据已隐藏]");
}

export function hasSensitiveLiteral(text: string) {
  return /\[(凭据|私钥)已隐藏\]/.test(text) || redactContext(text) !== text;
}

export function unsafeTemplate(text: string) {
  const literal = text.replace(
    /(?:\b(?:authorization|cookie|set-cookie)\s*:\s*(?:bearer\s+)?|(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key)\s*[:=]\s*|--(?:password|passwd|token|secret|api-key|access-key)\s+|-[ap]\s*)["']?\$\{[A-Za-z_]\w*\}["']?(?=\s|$|[;,])/gi,
    "",
  );
  return hasSensitiveLiteral(literal);
}
