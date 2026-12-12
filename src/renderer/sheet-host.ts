// In element full-screen the browser draws only the full-screen element and its children, so a sheet
// shown then has to sit inside it, and move out again when full-screen ends while it is open.
export function mountSheet(backdrop: HTMLElement): () => void {
  const place = () => (document.fullscreenElement ?? document.body).append(backdrop);
  place();
  document.addEventListener('fullscreenchange', place);
  return () => {
    document.removeEventListener('fullscreenchange', place);
    backdrop.remove();
  };
}
