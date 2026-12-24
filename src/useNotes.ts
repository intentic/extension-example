import { computed } from "vue";
import { host } from "./host";
import { type Note, readNotes } from "./notes";

/* The view's read. Three things here are the extension contract rather than style:
 *
 * The key's FIRST part is `example-notes`, which is the string the manifest's `contributes.files` entry names in
 * `invalidates`. That is the whole wiring: the agent's CLI writes `.intentic/example-notes.json`, the daemon's
 * watcher matches the declared path prefix, and this query refetches. No poll, no subscribe, nothing to
 * unsubscribe — and the owner saw at install which file this extension reads.
 *
 * The key is minted by `api.sandbox.key(...)`, which suffixes the active sandbox id, so a cache entry cannot
 * bleed across a sandbox switch.
 *
 * The read is `api.sandbox.query`, made the way the host makes its own: it waits for a sandbox that is not answering
 * yet, since a query fired at an unreachable daemon just produces an error the user can do nothing about, and `loaded`
 * is what the view has of it, which `<Await>` draws. */
export const useNotes = () => {
    const api = host();
    const { query, loaded } = api.sandbox.query({ queryKey: api.sandbox.key(`example-notes`), queryFn: readNotes });
    // The owner's own setting, read synchronously — the host loads declared settings before activate() runs.
    const limit = computed(() => Number(api.settings.get(`limit`) ?? 5));
    const all = computed<readonly Note[]>(() => query.data.value ?? []);
    return {
        all,
        shown: computed(() => all.value.slice(0, limit.value)),
        limit,
        loaded,
        refetch: query.refetch,
    };
};
