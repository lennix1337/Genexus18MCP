import * as assert from "assert";
import * as vm from "vm";
import * as vscode from "vscode";
import { PropertiesView } from "../../webviews/PropertiesView";
import {
  StructureView,
  handleDirtyStructurePanelDispose,
  parseDirtyStateMessage,
} from "../../webviews/StructureView";

const CSP_SOURCE = "vscode-webview://test";
const NONCE = "EDITUXNONCE789==";

function extractInlineScript(html: string): string {
  const match = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match, "expected inline <script> block in webview HTML");
  return match[1];
}

class FakeClassList {
  private set = new Set<string>();
  constructor(initial = "") {
    for (const token of initial.split(/\s+/).filter(Boolean)) {
      this.set.add(token);
    }
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) {
      this.set.add(token);
      return true;
    }
    this.set.delete(token);
    return false;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  toString(): string {
    return Array.from(this.set).join(" ");
  }
}

class FakeElement {
  tagName: string;
  id = "";
  private _className = "";
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  hidden = false;
  value = "";
  selected = false;
  type = "";
  title = "";
  htmlFor = "";
  private _text = "";
  private _innerHTML = "";
  style = {
    props: new Map<string, string>(),
    setProperty(k: string, v: string) {
      this.props.set(k, v);
    },
    removeProperty(k: string) {
      this.props.delete(k);
    },
  };
  listeners = new Map<string, Array<(e: any) => void>>();
  doc: FakeDocument;

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.doc = doc;
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this._className = val;
    this.classList = new FakeClassList(val);
  }

  get textContent(): string {
    return this._text;
  }
  set textContent(val: string) {
    this._text = String(val ?? "");
  }

  get innerText(): string {
    return this._text;
  }
  set innerText(val: string) {
    this._text = String(val ?? "");
  }

  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = String(val ?? "");
    this.children = [];
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    if (this.tagName === "SELECT" && child.tagName === "OPTION") {
      if (child.selected || this.children.length === 1) {
        this.value = child.value;
      }
    }
    return child;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
    if (name === "class") this.className = String(value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(type: string, event: Record<string, any> = {}) {
    const evt = {
      type,
      target: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      defaultPrevented: false,
      ...event,
    };
    const emit = (start: FakeElement | null) => {
      let node = start;
      while (node) {
        const list = node.listeners.get(type) ?? [];
        for (const fn of list) fn(evt);
        node = node.parentNode;
      }
    };
    emit(this);
    return evt;
  }

  focus() {
    this.doc.activeElement = this;
  }

  contains(other: FakeElement | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    const walk = (start: FakeElement | null): FakeElement | null => {
      let cur = start;
      while (cur) {
        if (selector === "[data-action]" && cur.dataset.action) return cur;
        if (selector === "tr[data-id]" && cur.tagName === "TR" && cur.dataset.id !== undefined) return cur;
        cur = cur.parentNode;
      }
      return null;
    };
    return walk(this);
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === "thead") return null;
    for (const child of this.children) {
      if (matchesSimpleSelector(child, selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    for (const child of this.children) {
      if (matchesSimpleSelector(child, selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  getBoundingClientRect() {
    return { height: 0, width: 0, top: 0, left: 0, bottom: 0, right: 0 };
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  if (selector === ".table-container") return el.classList.contains("table-container");
  if (selector === "tr[data-id]") return el.tagName === "TR" && el.dataset.id !== undefined;
  const actionMatch = /^\[data-action="([^"]+)"\]$/.exec(selector);
  if (actionMatch) return el.dataset.action === actionMatch[1];
  const fieldMatch = /^\[data-field="([^"]+)"\]$/.exec(selector);
  if (fieldMatch) return el.dataset.field === fieldMatch[1];
  return false;
}

class FakeDocument {
  elementsById = new Map<string, FakeElement>();
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Array<(e: any) => void>>();
  tableContainer: FakeElement | null = null;

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  register(id: string, tag = "div", className = ""): FakeElement {
    const el = this.createElement(tag);
    el.id = id;
    if (className) el.className = className;
    this.elementsById.set(id, el);
    return el;
  }

  getElementById(id: string): FakeElement | null {
    if (this.elementsById.has(id)) return this.elementsById.get(id)!;
    for (const root of this.elementsById.values()) {
      const found = this.findByIdRecursive(root, id);
      if (found) return found;
    }
    return null;
  }

  private findByIdRecursive(el: FakeElement, id: string): FakeElement | null {
    for (const c of el.children) {
      if (c.id === id) return c;
      const found = this.findByIdRecursive(c, id);
      if (found) return found;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === ".table-container") return this.tableContainer;
    return null;
  }

  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(type: string, event: Record<string, any> = {}) {
    const evt = {
      type,
      preventDefault() {
        this.defaultPrevented = true;
      },
      defaultPrevented: false,
      ...event,
    };
    for (const fn of this.listeners.get(type) ?? []) fn(evt);
    return evt;
  }
}

function createStructureHarness(isReadOnly = false) {
  const html = StructureView.getHtml("Customer", isReadOnly, CSP_SOURCE, NONCE);
  const script = extractInlineScript(html);
  const doc = new FakeDocument();
  doc.tableContainer = doc.register("table-container", "div", "table-container webview-main");
  doc.register("content", "div");
  doc.register("status", "div");
  doc.register("filter-input", "input");
  doc.register("webview-live-status", "div");
  doc.register("webview-live-alert", "div");
  if (!isReadOnly) {
    doc.register("btn-add-attr", "button");
    doc.register("btn-add-level", "button");
    doc.register("btn-save", "button", "primary");
  }
  const confirmBanner = doc.register("delete-confirm-banner", "div");
  confirmBanner.hidden = true;
  doc.register("delete-confirm-message", "span");
  doc.register("btn-confirm-delete", "button");
  doc.register("btn-cancel-delete", "button");
  const undoBanner = doc.register("undo-banner", "div");
  undoBanner.hidden = true;
  doc.register("undo-banner-message", "span");
  doc.register("btn-undo-delete", "button");
  doc.register("btn-dismiss-undo", "button");

  const posted: any[] = [];
  const windowListeners = new Map<string, Array<(e: any) => void>>();
  const win: Record<string, any> = {
    addEventListener(type: string, fn: (e: any) => void) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    dispatchMessage(data: any) {
      for (const fn of windowListeners.get("message") ?? []) {
        fn({ data });
      }
    },
  };

  const sandbox: Record<string, any> = {
    window: win,
    document: doc,
    console,
    setTimeout,
    acquireVsCodeApi: () => ({
      postMessage: (msg: any) => posted.push(JSON.parse(JSON.stringify(msg))),
    }),
  };
  vm.runInNewContext(script, sandbox);

  return { html, doc, win, posted, sandbox };
}

function createPropertiesHarness() {
  const html = PropertiesView.getHtml("Customer", "CustomerName", CSP_SOURCE, NONCE);
  const script = extractInlineScript(html);
  const doc = new FakeDocument();
  doc.register("prop-filter-input", "input");
  doc.register("status", "div");
  doc.register("props", "div");
  doc.register("webview-live-status", "div");
  doc.register("webview-live-alert", "div");

  const posted: any[] = [];
  const windowListeners = new Map<string, Array<(e: any) => void>>();
  const win: Record<string, any> = {
    addEventListener(type: string, fn: (e: any) => void) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    dispatchMessage(data: any) {
      for (const fn of windowListeners.get("message") ?? []) {
        fn({ data });
      }
    },
  };

  const sandbox: Record<string, any> = {
    window: win,
    document: doc,
    console,
    setTimeout,
    acquireVsCodeApi: () => ({
      postMessage: (msg: any) => posted.push(JSON.parse(JSON.stringify(msg))),
    }),
  };
  vm.runInNewContext(script, sandbox);

  return { html, doc, win, posted, sandbox };
}

suite("Webviews - dirty tracking, guards, undo, filtering, and rollback", () => {
  test("parseDirtyStateMessage validates dirtyState payloads strictly", () => {
    assert.deepStrictEqual(
      parseDirtyStateMessage({
        command: "dirtyState",
        isDirty: true,
        structure: { children: [{ name: "CustomerId" }] },
      }),
      { isDirty: true, structure: { children: [{ name: "CustomerId" }] } },
    );
    assert.deepStrictEqual(
      parseDirtyStateMessage({ command: "dirtyState", isDirty: false }),
      { isDirty: false },
    );
    assert.strictEqual(parseDirtyStateMessage({ command: "dirtyState", isDirty: true }), undefined);
    assert.strictEqual(
      parseDirtyStateMessage({ command: "dirtyState", isDirty: true, structure: { children: [{ name: 42 }] } }),
      undefined,
    );
    assert.strictEqual(parseDirtyStateMessage({ command: "save", isDirty: false }), undefined);
    assert.strictEqual(parseDirtyStateMessage(null), undefined);
  });

  test("StructureView.formatPanelTitle toggles dirty marker", () => {
    assert.strictEqual(StructureView.formatPanelTitle("Customer", false), "Customer - Structure");
    assert.strictEqual(StructureView.formatPanelTitle("Customer", true), "● Customer - Structure");
  });

  test("handleDirtyStructurePanelDispose offers Save Changes and Discard and saves draft on canonical ok and legacy Success", async () => {
    const origWarn = vscode.window.showWarningMessage;
    const origStatus = vscode.window.setStatusBarMessage;
    const origError = vscode.window.showErrorMessage;
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const errors: string[] = [];
    let nextResponse: {
      status?: string;
      isError?: boolean;
      error?: string | { code?: string; message?: string; hint?: string };
    } | null = { status: "ok" };
    const provider = {
      callMcpTool: async (toolName: string, args: Record<string, unknown>) => {
        calls.push({ tool: toolName, args });
        return nextResponse;
      },
    };

    try {
      (vscode.window as any).setStatusBarMessage = () => ({ dispose() {} });
      (vscode.window as any).showErrorMessage = async (msg: string) => {
        errors.push(msg);
        return undefined;
      };

      // Clean state: no prompt, no MCP call.
      let prompted = false;
      (vscode.window as any).showWarningMessage = async () => {
        prompted = true;
        return "Save Changes";
      };
      const cleanRes = await handleDirtyStructurePanelDispose(
        "Customer",
        "Transaction:Customer",
        { isDirty: false },
        provider,
      );
      assert.strictEqual(cleanRes, "clean");
      assert.strictEqual(prompted, false);
      assert.strictEqual(calls.length, 0);

      // Dirty state + Discard: prompts, no MCP call.
      (vscode.window as any).showWarningMessage = async () => "Discard";
      const discardRes = await handleDirtyStructurePanelDispose(
        "Customer",
        "Transaction:Customer",
        { isDirty: true, draft: { children: [{ name: "CustomerId" }] } },
        provider,
      );
      assert.strictEqual(discardRes, "discarded");
      assert.strictEqual(calls.length, 0);

      // Dirty state + Save Changes with canonical { status: "ok" }: saves synced draft.
      (vscode.window as any).showWarningMessage = async () => "Save Changes";
      const draft = { children: [{ name: "CustomerId" }, { name: "CustomerName" }] };
      nextResponse = { status: "ok" };
      const savedRes = await handleDirtyStructurePanelDispose(
        "Customer",
        "Transaction:Customer",
        { isDirty: true, draft },
        provider,
      );
      assert.strictEqual(savedRes, "saved");
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].tool, "genexus_structure");
      assert.deepStrictEqual(calls[0].args, {
        action: "update_visual",
        name: "Transaction:Customer",
        payload: draft,
      });
      assert.strictEqual(errors.length, 0);

      // Legacy { status: "Success" } compatibility also succeeds.
      nextResponse = { status: "Success" };
      const legacySavedRes = await handleDirtyStructurePanelDispose(
        "Customer",
        "Transaction:Customer",
        { isDirty: true, draft },
        provider,
      );
      assert.strictEqual(legacySavedRes, "saved");
      assert.strictEqual(errors.length, 0);

      // Canonical error object renders readable error message without [object Object].
      nextResponse = {
        status: "error",
        error: {
          code: "ValidationFailed",
          message: "Primary key missing.",
          hint: "Add a key attribute.",
        },
      };
      const errRes = await handleDirtyStructurePanelDispose(
        "Customer",
        "Transaction:Customer",
        { isDirty: true, draft },
        provider,
      );
      assert.strictEqual(errRes, "error");
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0].includes("Primary key missing."));
      assert.ok(errors[0].includes("Hint: Add a key attribute."));
      assert.ok(!errors[0].includes("[object Object]"));
    } finally {
      (vscode.window as any).showWarningMessage = origWarn;
      (vscode.window as any).setStatusBarMessage = origStatus;
      (vscode.window as any).showErrorMessage = origError;
    }
  });

  test("StructureView.show clears dirty indicator on canonical status ok and formats canonical save errors", async () => {
    const origCreatePanel = vscode.window.createWebviewPanel;
    const origStatus = vscode.window.setStatusBarMessage;
    const postedToWebview: any[] = [];
    const statusMessages: string[] = [];
    let receiveHandler: ((message: any) => Promise<void>) | undefined;
    let disposeHandler: (() => void) | undefined;

    const fakePanel = {
      title: "",
      reveal: () => {},
      dispose: () => {
        disposeHandler?.();
      },
      onDidDispose: (cb: () => void) => {
        disposeHandler = cb;
        return { dispose() {} };
      },
      webview: {
        cspSource: CSP_SOURCE,
        html: "",
        postMessage: async (msg: any) => {
          postedToWebview.push(msg);
          return true;
        },
        onDidReceiveMessage: (cb: (message: any) => Promise<void>) => {
          receiveHandler = cb;
          return { dispose() {} };
        },
      },
    };

    let saveResponse: any = { status: "ok" };
    const provider = {
      callMcpTool: async (_toolName: string, args: Record<string, unknown>) => {
        if (args.action === "get_visual") {
          return { status: "ok", code: "StructureRead", result: { children: [{ name: "CustomerId" }] } };
        }
        return saveResponse;
      },
    } as any;

    try {
      (vscode.window as any).createWebviewPanel = (
        _viewType: string,
        title: string,
      ) => {
        fakePanel.title = title;
        return fakePanel;
      };
      (vscode.window as any).setStatusBarMessage = (msg: string) => {
        statusMessages.push(msg);
        return { dispose() {} };
      };

      const uri = vscode.Uri.parse("gxkb18:/Transaction/CustomerSaveOkTest.gx");
      await StructureView.show(uri, provider);
      assert.ok(receiveHandler, "webview message handler must be registered");
      assert.strictEqual(fakePanel.title, "CustomerSaveOkTest - Structure");

      // Mark panel dirty via webview message.
      const draft = { children: [{ name: "CustomerId" }, { name: "CustomerEmail" }] };
      await receiveHandler!({ command: "dirtyState", isDirty: true, structure: draft });
      assert.strictEqual(fakePanel.title, "● CustomerSaveOkTest - Structure");

      // Save with canonical { status: "ok" } clears dirty title and posts success.
      saveResponse = { status: "ok" };
      await receiveHandler!({ command: "save", structure: draft });
      assert.strictEqual(fakePanel.title, "CustomerSaveOkTest - Structure");
      assert.ok(
        postedToWebview.some((m) => m.type === "success"),
        "StructureView must post success message on canonical ok",
      );
      assert.ok(
        statusMessages.some((m) => m.includes("Structure saved for CustomerSaveOkTest")),
      );

      // Save failure with canonical error object posts readable error without [object Object] or double Save failed.
      postedToWebview.length = 0;
      saveResponse = {
        status: "error",
        error: {
          code: "InvalidType",
          message: "Unsupported attribute type.",
          hint: "Use Numeric or VarChar.",
        },
      };
      await receiveHandler!({ command: "save", structure: draft });
      const errMsg = postedToWebview.find((m) => m.type === "error");
      assert.ok(errMsg, "StructureView must post error message on failure");
      assert.ok(errMsg.message.includes("Unsupported attribute type."));
      assert.ok(errMsg.message.includes("Hint: Use Numeric or VarChar."));
      assert.ok(!errMsg.message.includes("[object Object]"));
      assert.ok(!errMsg.message.includes("Save failed: Save failed"));
    } finally {
      disposeHandler?.();
      (vscode.window as any).createWebviewPanel = origCreatePanel;
      (vscode.window as any).setStatusBarMessage = origStatus;
    }
  });

  test("StructureView toolbar uses monochrome SVG icons with no raw emoji characters", () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(!html.includes("➕"), "toolbar must not contain raw plus emoji");
    assert.ok(!html.includes("📁"), "toolbar must not contain raw folder emoji");
    assert.ok(!html.includes("💾"), "toolbar must not contain raw save emoji");
    assert.ok(/id="btn-add-attr"><svg\b[^>]*aria-hidden="true"/.test(html), "Attr button must use monochrome SVG");
    assert.ok(/id="btn-add-level"><svg\b[^>]*aria-hidden="true"/.test(html), "Level button must use monochrome SVG");
    assert.ok(/id="btn-save"><svg\b[^>]*aria-hidden="true"/.test(html), "Save button must use monochrome SVG");
  });

  test("StructureView tracks dirty state across edits, supports Ctrl+S, and clears on save success", () => {
    const { doc, win, posted, sandbox } = createStructureHarness(false);
    win.dispatchMessage({
      type: "update",
      structure: {
        children: [
          { name: "CustomerId", isLevel: false, isKey: true, type: "Numeric(4)", description: "", formula: "", nullable: "No", children: [] },
        ],
      },
    });
    assert.strictEqual(doc.getElementById("status")!.innerText, "Loaded");
    assert.strictEqual(doc.getElementById("btn-save")!.classList.contains("is-dirty"), false);

    // Ctrl+S while clean does not post save.
    doc.dispatchEvent("keydown", { ctrlKey: true, key: "s" });
    assert.strictEqual(posted.filter((m) => m.command === "save").length, 0);

    // Unchanged updateLocalData does not mark dirty.
    vm.runInContext(`updateLocalData('0', 'name', 'CustomerId')`, vm.createContext(sandbox));
    assert.strictEqual(doc.getElementById("status")!.innerText, "Loaded");
    assert.strictEqual(posted.length, 0);

    // Editing a field marks dirty and syncs draft to host.
    vm.runInContext(`updateLocalData('0', 'description', 'Primary key')`, vm.createContext(sandbox));
    assert.strictEqual(doc.getElementById("status")!.innerText, "Unsaved changes");
    assert.strictEqual(doc.getElementById("btn-save")!.classList.contains("is-dirty"), true);
    assert.strictEqual(posted[posted.length - 1].command, "dirtyState");
    assert.strictEqual(posted[posted.length - 1].isDirty, true);

    // Ctrl+S while dirty triggers save.
    doc.dispatchEvent("keydown", { ctrlKey: true, key: "s" });
    const saveMsgs = posted.filter((m) => m.command === "save");
    assert.strictEqual(saveMsgs.length, 1);

    // Save success clears dirty marker and sets status to Saved.
    win.dispatchMessage({ type: "success" });
    assert.strictEqual(doc.getElementById("status")!.innerText, "Saved");
    assert.strictEqual(doc.getElementById("btn-save")!.classList.contains("is-dirty"), false);

    // toggleKey and addRow also mark dirty.
    vm.runInContext(`toggleKey('0')`, vm.createContext(sandbox));
    assert.strictEqual(doc.getElementById("status")!.innerText, "Unsaved changes");
    win.dispatchMessage({ type: "success" });
    vm.runInContext(`addRow(false)`, vm.createContext(sandbox));
    assert.strictEqual(doc.getElementById("status")!.innerText, "Unsaved changes");
  });

  test("StructureView guards deleting levels with children and supports single-step Undo", () => {
    const { doc, win, posted, sandbox } = createStructureHarness(false);
    const ctx = vm.createContext(sandbox);
    win.dispatchMessage({
      type: "update",
      structure: {
        children: [
          {
            name: "Address",
            isLevel: true,
            isKey: false,
            type: "",
            description: "",
            formula: "",
            nullable: "No",
            children: [
              { name: "AddressStreet", isLevel: false, isKey: false, type: "Character(40)", description: "", formula: "", nullable: "No", children: [] },
            ],
          },
        ],
      },
    });

    // Attempting to delete a non-empty level opens confirmation banner without deleting.
    vm.runInContext(`deleteRow('0')`, ctx);
    assert.strictEqual(doc.getElementById("delete-confirm-banner")!.hidden, false);
    assert.ok(doc.getElementById("delete-confirm-message")!.textContent.includes("Address"));
    assert.strictEqual(vm.runInContext(`currentData.children.length`, ctx), 1);

    // Cancelling keeps the level intact.
    doc.getElementById("btn-cancel-delete")!.dispatchEvent("click");
    assert.strictEqual(doc.getElementById("delete-confirm-banner")!.hidden, true);
    assert.strictEqual(vm.runInContext(`currentData.children.length`, ctx), 1);

    // Confirming deletes the level and shows Undo banner.
    vm.runInContext(`deleteRow('0')`, ctx);
    doc.getElementById("btn-confirm-delete")!.dispatchEvent("click");
    assert.strictEqual(vm.runInContext(`currentData.children.length`, ctx), 0);
    assert.strictEqual(doc.getElementById("status")!.innerText, "Unsaved changes");
    assert.strictEqual(doc.getElementById("undo-banner")!.hidden, false);

    // Clicking Undo restores the level with its child and clears dirty state since it was clean before delete.
    doc.getElementById("btn-undo-delete")!.dispatchEvent("click");
    assert.strictEqual(vm.runInContext(`currentData.children.length`, ctx), 1);
    assert.strictEqual(vm.runInContext(`currentData.children[0].children.length`, ctx), 1);
    assert.strictEqual(vm.runInContext(`currentData.children[0].children[0].name`, ctx), "AddressStreet");
    assert.strictEqual(doc.getElementById("undo-banner")!.hidden, true);
    assert.strictEqual(doc.getElementById("btn-save")!.classList.contains("is-dirty"), false);
    assert.deepStrictEqual(posted[posted.length - 1], { command: "dirtyState", isDirty: false });
  });

  test("StructureView renders empty-filter state with Clear filter button that restores rows and focus", () => {
    const { doc, win, sandbox } = createStructureHarness(false);
    const ctx = vm.createContext(sandbox);
    win.dispatchMessage({
      type: "update",
      structure: {
        children: [
          { name: "CustomerId", isLevel: false, isKey: true, type: "Numeric(4)", description: "", formula: "", nullable: "No", children: [] },
        ],
      },
    });

    const filterInput = doc.getElementById("filter-input")!;
    filterInput.value = "NoSuchAttribute";
    filterInput.dispatchEvent("input");

    const contentHtml = doc.getElementById("content")!.innerHTML;
    assert.ok(contentHtml.includes("empty-filter-state"), "expected empty-filter-state markup");
    assert.ok(contentHtml.includes("NoSuchAttribute"), "expected filter query in empty state message");
    assert.ok(contentHtml.includes("Clear filter"), "expected Clear filter button");

    vm.runInContext(`clearFilter()`, ctx);
    assert.strictEqual(filterInput.value, "");
    assert.ok(doc.getElementById("content")!.innerHTML.includes("CustomerId"), "expected rows restored");
    assert.strictEqual(doc.activeElement, filterInput, "expected focus restored to #filter-input");
  });

  test("PropertiesView skips unchanged blurs, saves on changed blur/Enter, rolls back on saveError, and filters properties", () => {
    const { html, doc, win, posted } = createPropertiesHarness();
    assert.ok(
      html.includes(`<label for="prop-filter-input" class="sr-only">Filter properties</label>`),
      "expected visually hidden label for property filter input",
    );

    win.dispatchMessage({
      type: "update",
      properties: [
        { name: "Caption", value: "Customer" },
        { name: "Visible", value: "True", options: ["True", "False"] },
      ],
    });

    const propsEl = doc.getElementById("props")!;
    const rows = propsEl.children.filter((c) => c.classList.contains("prop-row"));
    assert.strictEqual(rows.length, 2);

    const captionInput = rows[0].children[1].children[0];
    const visibleSelect = rows[1].children[1].children[0];

    // Blurring an unchanged text input posts zero setProperty messages and does not flicker status.
    captionInput.dispatchEvent("blur");
    assert.strictEqual(posted.length, 0);
    assert.strictEqual(doc.getElementById("status")!.innerText, "Loaded");

    // Changing and pressing Enter posts setProperty once; immediate blur with same pending value does not double-post.
    captionInput.value = "Client";
    captionInput.dispatchEvent("keydown", { key: "Enter" });
    captionInput.dispatchEvent("blur");
    assert.strictEqual(posted.length, 1);
    assert.deepStrictEqual(posted[0], { command: "setProperty", name: "Caption", value: "Client" });

    // saveSuccess updates last confirmed value; blurring again posts nothing.
    win.dispatchMessage({ type: "saveSuccess", name: "Caption", value: "Client" });
    assert.strictEqual(doc.getElementById("status")!.innerText, "Saved");
    captionInput.dispatchEvent("blur");
    assert.strictEqual(posted.length, 1);

    // Failed save reverts text input to last confirmed value, marks row error, and announces assertively.
    captionInput.value = "Invalid<>Value";
    captionInput.dispatchEvent("blur");
    assert.strictEqual(posted.length, 2);
    win.dispatchMessage({
      type: "saveError",
      name: "Caption",
      message: "Failed to set property: Rejected value",
    });
    assert.strictEqual(captionInput.value, "Client", "failed text input must revert to last confirmed value");
    assert.strictEqual(rows[0].classList.contains("prop-row-error"), true);
    assert.strictEqual(captionInput.getAttribute("aria-invalid"), "true");
    assert.strictEqual(doc.getElementById("status")!.innerText, "Error");
    assert.ok(
      doc.getElementById("webview-live-alert")!.textContent.includes("Rejected value"),
      "assertive live region must announce saveError",
    );

    // Failed save also reverts select control to last confirmed value.
    visibleSelect.value = "False";
    visibleSelect.dispatchEvent("change");
    assert.strictEqual(posted.length, 3);
    win.dispatchMessage({
      type: "saveError",
      name: "Visible",
      message: "Read-only property",
    });
    assert.strictEqual(visibleSelect.value, "True", "failed select must revert to last confirmed value");
    assert.strictEqual(rows[1].classList.contains("prop-row-error"), true);

    // Filtering to a non-matching query hides all rows and displays Clear filter.
    const filterInput = doc.getElementById("prop-filter-input")!;
    const emptyFilterEl = propsEl.children[propsEl.children.length - 1];
    assert.strictEqual(emptyFilterEl.hidden, true);
    filterInput.value = "NonExistentProp";
    filterInput.dispatchEvent("input");
    assert.strictEqual(rows[0].hidden, true);
    assert.strictEqual(rows[1].hidden, true);
    assert.strictEqual(emptyFilterEl.hidden, false);

    // Clicking Clear filter restores all rows and focuses the filter input.
    const clearBtn = doc.getElementById("btn-clear-prop-filter")!;
    clearBtn.dispatchEvent("click");
    assert.strictEqual(filterInput.value, "");
    assert.strictEqual(rows[0].hidden, false);
    assert.strictEqual(rows[1].hidden, false);
    assert.strictEqual(emptyFilterEl.hidden, true);
    assert.strictEqual(doc.activeElement, filterInput);
  });
});
