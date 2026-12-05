export interface PluginFs {
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(path: string): Promise<string[]>;
  /** The entries of the folder `path`; unlike `list`, any error (missing, no access) is thrown. */
  readdir?(path: string): Promise<string[]>;
  /**
   * The canonical absolute path of `path` with every symlink resolved, or null when it does not
   * exist. Optional: in-memory implementations have no links to resolve.
   */
  realpath?(path: string): Promise<string | null>;
  /** The target of the link at `path`, or null when `path` is missing or not a link. Optional. */
  readlink?(path: string): Promise<string | null>;
  /** Creates a link at `path` to the absolute `target` (a junction on Windows) and its parents. */
  symlink?(target: string, path: string): Promise<void>;
  /** Removes the link at `path` itself, never recursively; fails for a directory. */
  removeLink?(path: string): Promise<void>;
}
