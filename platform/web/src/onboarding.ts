// Purpose: Install Desktop's first-run onboarding snapshot into a new web profile.
import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** First-window path and browser preferences, only for a profile with no database yet. */
export interface OnboardingView {
  readonly path: string;
  readonly localStorage: Readonly<Record<string, string>>;
}

// The web package reads the same portable snapshot Desktop installs; nothing here
// imports application services, so the database is built before the runtime opens it.
const contentDirectory = resolve(
  import.meta.dirname,
  "../../desktop/src/onboarding/content",
);

/**
 * Installs the bundled onboarding snapshot when `<home>/openchart.sqlite3` does not exist.
 * Mirrors platform/desktop/src/onboarding/content/content.ts: builds a temporary database,
 * copies the starter studies into the default workspace, then publishes the database with an
 * exclusive atomic hard link. Existing profiles and studies are never touched.
 * @example const onboarding = await prepareOnboardingContent(home);
 */
export async function prepareOnboardingContent(
  home: string,
): Promise<OnboardingView | undefined> {
  await mkdir(home, { recursive: true });
  const root = await realpath(home);
  const destination = join(root, "openchart.sqlite3");
  try {
    await lstat(destination);
    return undefined;
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT"))
      throw cause;
  }

  const workspace = join(root, "workspaces", "default");
  const directory = await mkdtemp(join(root, ".onboarding-content-"));
  try {
    const [schema, content, viewText] = await Promise.all([
      readFile(join(contentDirectory, "onboarding-content-schema.sql"), "utf8"),
      readFile(join(contentDirectory, "onboarding-content.sql"), "utf8"),
      readFile(join(contentDirectory, "view.json"), "utf8"),
    ]);
    const filename = join(directory, "openchart.sqlite3");
    const database = new DatabaseSync(filename);
    try {
      database.function("onboarding_workspace_root", () => workspace);
      database.exec(
        `PRAGMA foreign_keys = ON; BEGIN;\n${schema}\n${content}\nCOMMIT;`,
      );
    } finally {
      database.close();
    }
    // Starter studies belong to the user from the start: editable, never reinstalled.
    const studies = join(workspace, "studies");
    await mkdir(studies, { recursive: true });
    for (const name of await readdir(join(contentDirectory, "studies")))
      try {
        await copyFile(
          join(contentDirectory, "studies", name),
          join(studies, name),
          constants.COPYFILE_EXCL,
        );
      } catch (cause) {
        if (!(
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "EEXIST"
        ))
          throw cause;
      }
    try {
      await link(filename, destination);
    } catch (cause) {
      // Another first launch may have finished while this snapshot was built.
      if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
        return undefined;
      throw cause;
    }
    const view = JSON.parse(viewText) as {
      path: string;
      localStorage: Record<string, unknown>;
    };
    return {
      path: view.path,
      localStorage: Object.fromEntries(
        Object.entries(view.localStorage).map(([key, value]) => [
          key,
          JSON.stringify(value),
        ]),
      ),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
