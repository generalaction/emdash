export interface PluginFs {
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(path: string): Promise<string[]>;
  /**
   * The canonical absolute path of `path` with every symlink resolved, or null when it does not
   * exist. Optional: in-memory implementations have no links to resolve.
   */
  realpath?(path: string): Promise<string | null>;
}
