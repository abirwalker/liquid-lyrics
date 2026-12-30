// In element full-screen the browser draws only the full-screen element and its children, so a sheet
// shown then has to sit inside it, and move out again when full-screen ends while it is open.
export function mountSheet(backdrop: HTMLElement): () => void {
  const place = () => {
    const host = document.fullscreenElement ?? document.body;
    // A late fullscreenchange can arrive after mounting. Re-appending would drop focus.
    if (backdrop.parentElement !== host) host.append(backdrop);
  };
  place();
  document.addEventListener('fullscreenchange', place);
  return () => {
    document.removeEventListener('fullscreenchange', place);
    backdrop.remove();
  };
}
