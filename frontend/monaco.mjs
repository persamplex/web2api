import * as monaco from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/editor/contrib/find/browser/findController.js';
import 'monaco-editor/editor/contrib/suggest/browser/suggestController.js';
import 'monaco-editor/editor/contrib/codelens/browser/codeLensCache.js';
import 'monaco-editor/editor/contrib/inlayHints/browser/inlayHintsController.js';
import 'monaco-editor/editor/contrib/documentSymbols/browser/outlineModel.js';
import 'monaco-editor/editor/common/services/treeViewsDndService.js';
import 'monaco-editor/platform/actionWidget/browser/actionWidget.js';
import { jsonDefaults } from 'monaco-editor/language/json/monaco.contribution.js';

globalThis.MonacoEnvironment = {
  getWorker(_, label) {
    return new Worker(label === 'json' ? '/assets/json.worker.js' : '/assets/editor.worker.js', { type: 'module' });
  }
};

const uri = monaco.Uri.parse('file:///adapter.json');
const string = { type: 'string' };
const selectorNames = ['input', 'send', 'user', 'response', 'generating', 'newChat', 'model', 'signedIn', 'modelMenu', 'modelOption'];
jsonDefaults.setDiagnosticsOptions({
  validate: true,
  enableSchemaRequest: false,
  schemas: [{
    uri: 'web2api://adapter/schema',
    fileMatch: [uri.toString()],
    schema: {
      type: 'object',
      required: ['url', 'model', 'modelLabel', 'selectors'],
      additionalProperties: false,
      properties: {
        url: { type: 'string', format: 'uri', description: 'Authorized provider URL' },
        model: { ...string, description: 'API identifier for the primary model' },
        modelLabel: { ...string, description: 'Exact primary model label on the page' },
        origins: { type: 'array', items: string, maxItems: 16 },
        models: { type: 'array', maxItems: 7, items: {
          type: 'object', required: ['id', 'label'], additionalProperties: false, properties: { id: string, label: string }
        } },
        selectors: {
          type: 'object',
          required: selectorNames.slice(0, 7),
          additionalProperties: false,
          properties: Object.fromEntries(selectorNames.map(name => [name, { ...string, maxLength: 500 }]))
        }
      }
    }
  }]
});

export function theme(dark) {
  monaco.editor.setTheme(dark ? 'vs-dark' : 'vs');
}

const common = {
  automaticLayout: true, minimap: { enabled: false }, fontSize: 13,
  scrollBeyondLastLine: false, padding: { top: 8, bottom: 8 }
};

export function attach(container, value, onChange, onValidate, onFormat) {
  const model = monaco.editor.createModel(value, 'json', uri);
  const instance = monaco.editor.create(container, {
    ...common, model, editContext: false, ariaLabel: 'Declarative adapter JSON', tabSize: 2, tabFocusMode: true
  });
  const change = model.onDidChangeContent(() => onChange(model.getValue()));
  instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, onValidate);
  instance.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, onFormat);
  return {
    set(text) {
      if (text === model.getValue()) return;
      instance.pushUndoStop();
      instance.executeEdits('adapter', [{ range: model.getFullModelRange(), text }]);
      instance.pushUndoStop();
    },
    dispose() { change.dispose(); instance.dispose(); model.dispose(); }
  };
}

export function diff(container, previous, current) {
  const original = monaco.editor.createModel(previous, 'json');
  const modified = monaco.editor.createModel(current, 'json');
  const editor = monaco.editor.createDiffEditor(container, {
    ...common, readOnly: true, originalEditable: false, renderSideBySide: true
  });
  editor.setModel({ original, modified });
  return () => { editor.dispose(); original.dispose(); modified.dispose(); };
}
