import type { Disposable } from "@intentic/extension-api";
import { sandboxLedger, sandboxPoll, sandboxScopeGuard } from "@intentic/extension-api";
import { host } from "./host";
import { type Note, readNotes } from "./notes";

/* THE RAIL BADGE — module state owned by activate(), on its own poll, and why it can't be either of the two
 * things that look simpler.
 *
 * Not the view's query: nothing observes an unmounted view, so a badge fed from it could only tell you things
 * while you were already looking at the view that shows them.
 *
 * Not the file-change push either, for the same reason — `contributes.files` invalidates query keys, and
 * invalidation only reaches a query something is watching. The push is what makes an OPEN view live; a poll is
 * what makes a CLOSED tile informative. This extension uses both, which is the honest general shape.
 *
 * What it counts is notes the reader has not opened the view for since. That clears by acting rather than by
 * waiting, which is the bar the api docs set for spending a permanent slot in the rail.
 *
 * Two helpers from the api carry the parts that are easy to get wrong:
 *
 * `sandboxPoll` holds the count per SANDBOX. A plain `ref` here would carry one sandbox's count into the next
 * after a switch; the poll's state is reset by the host on every switch, and a read that started in the old
 * sandbox is dropped rather than landing in the new one. It also wakes on workspace file changes, so the tile
 * moves within a second of a note landing rather than on the next tick.
 *
 * `sandboxLedger` keeps the acknowledgement in a FILE in the workspace. In memory it would be forgotten by a
 * reload (every note new again), and two windows would each hold their own. In the workspace it is one answer
 * for every window and browser, and it belongs to the sandbox whose notes it acknowledges. */
export const SEEN_PATH = `.intentic/example-seen.json`;
const seen = sandboxLedger(host, SEEN_PATH);
// The one entry the file holds: the `at` of the newest note a view was open for. Notes are stamped with ISO times,
// which compare as strings.
const NEWEST = `newest`;

// Slow on purpose: this drives a glance, not a workflow. The view's own query serves anyone actually reading, and
// the file wake covers a note landing between ticks.
const POLL_MS = 30_000;

// Views open in THIS window. Not a ref and not per sandbox: it is a fact about the page, which a view's mount and
// unmount keep true, and the poll only reads it.
let open = 0;

const unseenAfter = (notes: readonly Note[], mark: string | undefined): number =>
    mark === undefined ? notes.length : notes.filter((note) => note.at > mark).length;

const { state: unseen, start, refresh } = sandboxPoll<number>({
    host,
    everyMs: POLL_MS,
    initial: () => 0,
    read: async () => {
        // Taken before anything is awaited: a read a view asked for acknowledges what it finds even if the view
        // has closed by the time the file answers, so leaving the view never loses the acknowledgement.
        const showing = open > 0;
        const current = sandboxScopeGuard();
        const notes = await readNotes();
        const mark = (await seen.read())[NEWEST];
        const newest = notes[0]?.at;
        if (showing && newest !== undefined && (mark === undefined || newest > mark) && current()) {
            // Clears only once the file says so: a write that did not land (the sandbox switched under it, or the
            // daemon refused it) leaves the count standing for the next read to try again.
            if (await seen.mark({ [NEWEST]: newest })) {
                return 0;
            }
        }
        return unseenAfter(notes, mark);
    },
});

export const startBadge = (): Disposable => start();

// Read inside the host's own computed, so touching the ref here is what repaints the tile. Cheap and pure: it
// derives from state this module already holds and never fetches.
export const unseenCount = (): number => unseen.value;

/* Called when the view mounts; the answer is called when it unmounts. Opening the view IS the acknowledgement, and
 * while it stays open every note that lands is seen as it lands: the poll acknowledges whatever it reads while a
 * view is open. The view itself never writes, so nothing it does on its way out can be lost with it. */
export const viewing = (): (() => void) => {
    open += 1;
    refresh();
    let closed = false;
    return () => {
        if (!closed) {
            closed = true;
            open -= 1;
        }
    };
};
