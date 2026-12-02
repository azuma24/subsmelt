// A path is a run without whitespace holding at least two separators, so "a/b"
// in prose survives. Paths with spaces are only partly masked: a near miss keeps
// two groups apart, which is safer than merging unrelated messages.
const PATH = /(?:[A-Za-z]:)?[\\/][^\s"'()<>]*[\\/][^\s"'()<>:]*/g;
const NUMBER = /\d+/g;

/** The message with file paths and numbers masked, so repeats of one problem group together. */
export function logPattern(message: string): string {
  return message.replace(PATH, "<path>").replace(NUMBER, "#");
}
