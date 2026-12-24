/** Team docs contain real passwords. PERBot links to the page instead of repeating them in a channel. */
const HIDDEN = '[hidden: open the page]';
const LABELED = /\b(pass(?:word|code|wd|phrase)|pwd|api[ _-]?key|secret(?:[ _-]?key)?|access[ _-]?token|auth[ _-]?token)\b(["'*`|\s]*(?:is\s+|[:=|]\s*)["'*`\s]*)([^\s"'`|]{4,})/gi;
const KNOWN_TOKENS =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|(?:ntn|secret)_[A-Za-z0-9]{30,})/g;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_LOGIN = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
const CREDENTIAL_PAGE = /\b(?:passwords?|passcodes?|credentials|logins)\b/i;

export function redactSecrets(text: string): string {
  return text
    .replace(PRIVATE_KEY, HIDDEN)
    .replace(KNOWN_TOKENS, HIDDEN)
    .replace(URL_LOGIN, `$1${HIDDEN}@`)
    .replace(LABELED, (all, label: string, sep: string, value: string) =>
      // "password: required" and code like `secret = process.env.X` aren't secrets.
      /^(?:required|optional|reset|none|null|undefined|string|str|true|false|\[hidden:?)$/i.test(value) || /^(?:process\.|os\.|config\.|env\.|self\.|this\.|\$\{|<|\()/.test(value)
        ? all
        : `${label}${sep}${HIDDEN}`
    );
}

/** For a page that exists to list logins, tables rarely label each value, so none of its text is used. */
export function safePageText(title: string, text: string): string {
  return CREDENTIAL_PAGE.test(title) ? '(This page lists logins. PERBot does not repeat them; open the page.)' : redactSecrets(text);
}
