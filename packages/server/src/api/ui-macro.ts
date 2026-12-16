/**
 * Runs while the server is bundled (and, from source, while this import is read): the built
 * web UI becomes text inside the program, so that the executable serves it with no file beside it.
 */
import { readBuiltUi } from "@lanterna-rubra/ui/embed";

export function builtUi(): Record<string, string> {
  return readBuiltUi();
}
