/**
 * True for a key press that an input method editor (IME) handles, such as the Enter that accepts a
 * Japanese or Chinese candidate. Safari ends the composition before that keydown, so there only the
 * key code 229 shows it.
 */
export function isImeKeydown(e: KeyboardEvent): boolean {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- no other property reports this in Safari
  return e.isComposing || e.keyCode === 229;
}
