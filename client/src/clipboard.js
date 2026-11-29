// navigator.clipboard only exists on HTTPS and localhost, and this app is usually opened over
// plain HTTP on a home network, where selecting a hidden field and copying it still works.
export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Refused (permissions, unfocused page): try the older way.
    }
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  try {
    if (!document.execCommand('copy')) throw new Error('Clipboard is not available');
  } finally {
    field.remove();
  }
}
