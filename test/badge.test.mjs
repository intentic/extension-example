import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { resetSandboxScope, useLoaded } from "@intentic/extension-api";
import { useQuery, VueQueryPlugin } from "@tanstack/vue-query";
import { computed, createRenderer } from "vue";

/* The badge across the things that outlive a view: a reload, a second window, a sandbox switch, and a view closed
 * while its acknowledgement is still being written. Against the BUILT bundle, like activate.test.mjs, and with the
 * real view mounted, so what is tested is what the owner gets.
 *
 * A window is a fresh copy of the bundle (`?window=N` makes node load it again), with the module state a reload
 * starts from. The host stub keeps one workspace per sandbox in memory, refuses any route the manifest did not
 * declare, and says which files changed, as the daemon's watcher does. The view renders through a renderer with no
 * DOM: nothing is drawn, but it mounts and unmounts as it would in the app. */

const manifest = JSON.parse(await readFile(new URL(`../intentic-extension.json`, import.meta.url), `utf8`));
const declaredRoutes = new Set(manifest.permissions?.sandbox ?? []);

// The kit, as the app publishes it: components that render their content, and directives that do nothing.
globalThis.__intenticHost = {
    modules: {
        "@intentic/extension-ui": new Proxy({}, { get: (_, name) => (/^v[A-Z]/.test(String(name)) ? {} : (_props, { slots }) => slots.default?.()) }),
    },
};

const NOTES = `.intentic/example-notes.json`;
const SEEN = `.intentic/example-seen.json`;
const notesFile = (...ats) => `${JSON.stringify({ notes: ats.map((at, index) => ({ at, text: `note ${index + 1}` })) })}\n`;

const sandboxes = { a: new Map(), b: new Map() };
let active = `a`;
const listeners = new Set();
// Held writes and reads wait on these until a test lets them through.
let holdWrites;
let holdReads;
const windows = [];

const changed = (paths) => {
    for (const listener of listeners) {
        listener(paths);
    }
};

const allowed = (route) => assert.ok(declaredRoutes.has(route), `${route} is not declared in permissions.sandbox`);

// One file read as the daemon answers it, from the sandbox the request went to, even if a switch lands meanwhile.
const readFrom = async (path) => {
    allowed(`GET /workspace/file`);
    const files = sandboxes[active];
    await holdReads?.promise;
    return files.get(path);
};

const hostApi = (views) => ({
    apiVersion: `2.1.0`,
    views: {
        register: (view) => {
            views.push(view);
            return { dispose: () => {} };
        },
    },
    commands: { register: () => ({ dispose: () => {} }) },
    settings: { get: (key) => (key === `limit` ? 5 : undefined) },
    navigate: () => {},
    sandbox: {
        reachable: () => true,
        key: (...parts) => [...parts, `sandbox-${active}`],
        // The view's read, made as the host makes it: a vue-query read, and what the view has of it.
        query: (spec) => {
            const query = useQuery(spec);
            const error = computed(() => query.error.value?.message);
            const loaded = useLoaded(() => ({ data: query.data.value, error: error.value, fetching: query.isFetching.value, wanted: true }));
            return { query, error, loaded };
        },
        json: async (route) => {
            const path = new URL(route, `http://daemon`).searchParams.get(`path`);
            const content = await readFrom(path);
            if (content === undefined) {
                throw new Error(`404 ${path}`);
            }
            return { path, content };
        },
        rpc: {
            workspace: {
                file: async ({ path }) => {
                    const content = await readFrom(path);
                    return content === undefined ? { present: false } : { present: true, content };
                },
            },
        },
    },
    workspace: {
        readJson: async (path) => {
            const content = await readFrom(path);
            return content === undefined ? undefined : JSON.parse(content);
        },
        write: async (path, body) => {
            allowed(`POST /workspace/upload`);
            const files = sandboxes[active];
            await holdWrites?.promise;
            files.set(path, body);
            changed([path]);
        },
        onDidChangeFiles: (listener) => {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
        },
    },
});

// Enough of a DOM for Vue to mount, patch and unmount into.
const element = (type, text = ``) => ({ type, text, children: [], parent: null });
const detach = (child) => {
    if (child.parent !== null) {
        child.parent.children.splice(child.parent.children.indexOf(child), 1);
        child.parent = null;
    }
};
const renderer = createRenderer({
    createElement: (tag) => element(tag),
    createText: (text) => element(`#text`, text),
    createComment: (text) => element(`#comment`, text),
    setText: (node, text) => {
        node.text = text;
    },
    setElementText: (node, text) => {
        node.children = [{ ...element(`#text`, text), parent: node }];
    },
    insert: (child, parent, anchor) => {
        detach(child);
        const at = anchor ? parent.children.indexOf(anchor) : -1;
        parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
        child.parent = parent;
    },
    remove: detach,
    parentNode: (node) => node.parent,
    nextSibling: (node) => (node.parent === null ? null : (node.parent.children[node.parent.children.indexOf(node) + 1] ?? null)),
    patchProp: () => {},
});

// A window: the bundle loaded afresh and activated, its badge as the rail reads it, and its view to open and close.
const openWindow = async () => {
    const { activate } = await import(`../dist/extension.js?window=${windows.length + 1}`);
    const views = [];
    const context = { extensionId: `intentic.example`, subscriptions: [] };
    activate(hostApi(views), context);
    const window = {
        badge: () => views[0].badge(views[0].detect([], [])[0])?.count ?? 0,
        openView: async () => {
            const app = renderer.createApp(await views[0].view());
            app.use(VueQueryPlugin);
            app.mount(element(`root`));
            return () => app.unmount();
        },
        close: () => {
            for (const subscription of context.subscriptions) {
                subscription.dispose();
            }
        },
    };
    windows.push(window);
    return window;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what) => {
    const deadline = Date.now() + 2_000;
    while (!check()) {
        if (Date.now() > deadline) {
            assert.fail(what);
        }
        await sleep(10);
    }
};
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
};

beforeEach(() => {
    sandboxes.a.clear();
    sandboxes.b.clear();
    active = `a`;
    holdWrites = undefined;
    holdReads = undefined;
    resetSandboxScope();
});

afterEach(() => {
    for (const window of windows) {
        window.close();
    }
    listeners.clear();
});

test(`a note seen in one window is seen in every window, and after a reload`, async () => {
    sandboxes.a.set(NOTES, notesFile(`2026-01-01T00:00:00.000Z`, `2026-01-02T00:00:00.000Z`));
    const first = await openWindow();
    const second = await openWindow();
    await until(() => first.badge() === 2 && second.badge() === 2, `both windows count two unread notes`);

    const closeView = await first.openView();
    await until(() => first.badge() === 0, `opening the view clears its own window's badge`);
    // The other window has no view open; it learns from the workspace, where the acknowledgement is.
    await until(() => second.badge() === 0, `the other window agrees`);
    closeView();

    const reloaded = await openWindow();
    await sleep(50);
    assert.equal(reloaded.badge(), 0, `a reload does not make seen notes new again`);

    // A note that lands while nobody has the view open is new everywhere.
    sandboxes.a.set(NOTES, notesFile(`2026-01-01T00:00:00.000Z`, `2026-01-02T00:00:00.000Z`, `2026-01-03T00:00:00.000Z`));
    changed([NOTES]);
    await until(() => first.badge() === 1 && second.badge() === 1 && reloaded.badge() === 1, `every window counts the new note`);
});

test(`closing the view while its acknowledgement is being written does not lose it`, async () => {
    sandboxes.a.set(NOTES, notesFile(`2026-01-01T00:00:00.000Z`));
    const window = await openWindow();
    await until(() => window.badge() === 1, `the note counts as unread`);

    holdWrites = deferred();
    const closeView = await window.openView();
    await sleep(50);
    closeView();
    holdWrites.resolve();
    await until(() => window.badge() === 0, `the acknowledgement landed after the view had gone`);

    const reloaded = await openWindow();
    await sleep(50);
    assert.equal(reloaded.badge(), 0);
});

test(`a sandbox switch takes the count to the new sandbox, and a read from before it does not follow`, async () => {
    sandboxes.a.set(NOTES, notesFile(`2026-01-01T00:00:00.000Z`, `2026-01-02T00:00:00.000Z`, `2026-01-03T00:00:00.000Z`));
    const window = await openWindow();
    await until(() => window.badge() === 3, `sandbox a's three notes count`);

    // A read starts in sandbox a and answers after the switch to b, which has no notes.
    holdReads = deferred();
    changed([NOTES]);
    await sleep(450);
    active = `b`;
    resetSandboxScope();
    assert.equal(window.badge(), 0, `sandbox a's count is not shown for sandbox b`);
    holdReads.resolve();
    holdReads = undefined;
    await sleep(50);
    assert.equal(window.badge(), 0, `the read that went to sandbox a does not land in b`);

    sandboxes.b.set(NOTES, notesFile(`2026-02-01T00:00:00.000Z`));
    changed([NOTES]);
    await until(() => window.badge() === 1, `sandbox b's own note counts`);
});
