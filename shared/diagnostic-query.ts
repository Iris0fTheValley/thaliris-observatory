const redacted = '[redacted]';

export function redactDiagnosticQuery(text: string): string {
  return text
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/[^\s?#"'<>]+|(?<![\w:/\\])\/{1,2}[^\s?#"'<>]+)([?#])[^\s"'<>]+/gi, '$1$2' + redacted)
    .replace(/([?#])(?=[^\s"'<>#]*=)[^\s"'<>#]+(?:#[^\s"'<>]*)?/g, '$1' + redacted);
}
