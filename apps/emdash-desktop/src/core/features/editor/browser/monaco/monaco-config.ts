/**
 * Monaco syntax, completion and formatting configuration.
 * The editor routes hover, navigation and diagnostics between host and local workers.
 */
import type * as monaco from 'monaco-editor';
import { log } from '@core/primitives/logging/browser/logger';

const DIAGNOSTICS_OPTIONS: monaco.typescript.DiagnosticsOptions = {
  // Monaco runs without the full project/type environment here, so semantic
  // errors are often misleading in the file editor.
  noSemanticValidation: true,
  noSyntaxValidation: false,
};

/**
 * Configure syntax services; overlapping providers are registered by the editor router.
 */
export function configureMonacoLanguages(monacoInstance: typeof monaco): void {
  try {
    configureTypeScriptDefaults(monacoInstance);
    configureJavaScriptDefaults(monacoInstance);
    for (const defaults of [
      monacoInstance.typescript.typescriptDefaults,
      monacoInstance.typescript.javascriptDefaults,
      monacoInstance.css.cssDefaults,
      monacoInstance.css.scssDefaults,
      monacoInstance.css.lessDefaults,
      monacoInstance.html.htmlDefaults,
      monacoInstance.json.jsonDefaults,
    ]) {
      defaults.setModeConfiguration({
        ...defaults.modeConfiguration,
        hovers: false,
        definitions: false,
        references: false,
        diagnostics: false,
      });
    }
  } catch (error) {
    log.warn('Failed to configure Monaco language settings:', error);
  }
}

function configureTypeScriptDefaults(monacoInstance: typeof monaco): void {
  const ts = monacoInstance.typescript;

  ts.typescriptDefaults.setCompilerOptions({
    target: ts.ScriptTarget.ES2020,
    lib: ['es2020', 'dom', 'dom.iterable'],
    allowJs: false,
    skipLibCheck: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    strict: true,
    forceConsistentCasingInFileNames: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    resolveJsonModule: true,
    isolatedModules: true,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
    typeRoots: ['./node_modules/@types'],
    types: ['react', 'react-dom', 'node'],
  });
  ts.typescriptDefaults.setDiagnosticsOptions(DIAGNOSTICS_OPTIONS);
  ts.typescriptDefaults.setEagerModelSync(true);
}

function configureJavaScriptDefaults(monacoInstance: typeof monaco): void {
  const ts = monacoInstance.typescript;

  ts.javascriptDefaults.setCompilerOptions({
    target: ts.ScriptTarget.ES2020,
    lib: ['es2020', 'dom', 'dom.iterable'],
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.React,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
  });
  ts.javascriptDefaults.setDiagnosticsOptions(DIAGNOSTICS_OPTIONS);
  ts.javascriptDefaults.setEagerModelSync(true);
}

export function configureMonacoEditor(editor: monaco.editor.IStandaloneCodeEditor): void {
  editor.updateOptions({
    quickSuggestions: {
      other: true,
      comments: false,
      strings: true,
    },
    suggestOnTriggerCharacters: true,
    parameterHints: {
      enabled: true,
    },
    wordBasedSuggestions: 'off',
    suggest: {
      showKeywords: true,
      showSnippets: true,
      showClasses: true,
      showFunctions: true,
      showVariables: true,
    },
  });
}

export function addMonacoKeyboardShortcuts(
  editor: monaco.editor.IStandaloneCodeEditor,
  monacoInstance: typeof monaco,
  handlers: {
    onSave?: () => void;
    onSaveAll?: () => void;
  }
): void {
  if (handlers.onSave) {
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, handlers.onSave);
  }

  if (handlers.onSaveAll) {
    editor.addCommand(
      monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyMod.Shift | monacoInstance.KeyCode.KeyS,
      handlers.onSaveAll
    );
  }
}
