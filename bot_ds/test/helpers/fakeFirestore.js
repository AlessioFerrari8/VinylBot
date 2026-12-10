/**
 * firebase-admin finto, in memoria: niente rete e niente Firestore di produzione.
 * Copre solo quello che usa il bot (doc, where/orderBy/limit, transazioni, batch,
 * getAll, increment). Con failWrites = true ogni scrittura lancia, come un Firestore
 * giu' o in contesa.
 */

const INCREMENT = Symbol('increment');
const SERVER_TIME = Symbol('serverTimestamp');

const clone = value => (value === undefined ? undefined : structuredClone(value));
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

function resolve(value, current) {
    if (value?.[INCREMENT] !== undefined) return (typeof current === 'number' ? current : 0) + value[INCREMENT];
    if (value?.[SERVER_TIME]) return new Date();
    return value;
}

/** set con merge: oggetti annidati fusi campo per campo, sentinel risolti. */
function deepMerge(target, patch) {
    const out = isPlain(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
        if (isPlain(value) && value[INCREMENT] === undefined && !value[SERVER_TIME]) {
            out[key] = deepMerge(out[key], value);
        } else {
            out[key] = resolve(value, out[key]);
        }
    }
    return out;
}

/** set senza merge: sentinel risolti, il resto sostituito. */
function replaceWith(patch) {
    return deepMerge({}, patch);
}

function writeError() {
    const err = new Error('10 ABORTED: Too much contention on these documents.');
    err.code = 10;
    return err;
}

function notFound(path) {
    const err = new Error(`5 NOT_FOUND: No document to update: ${path}`);
    err.code = 5;
    return err;
}

function createFakeFirestore() {
    const docs = new Map(); // path -> data
    const state = { failWrites: false, writes: 0 };
    let autoId = 0;

    const checkWrite = () => {
        if (state.failWrites) throw writeError();
        state.writes += 1;
    };

    function snapshot(ref) {
        const data = docs.get(ref.path);
        return { id: ref.id, ref, exists: data !== undefined, data: () => clone(data) };
    }

    function applySet(ref, data, opts) {
        docs.set(ref.path, opts?.merge ? deepMerge(docs.get(ref.path), data) : replaceWith(data));
    }

    function applyUpdate(ref, data) {
        if (!docs.has(ref.path)) throw notFound(ref.path);
        const current = clone(docs.get(ref.path));
        for (const [key, value] of Object.entries(data)) {
            const parts = key.split('.');
            let obj = current;
            for (const part of parts.slice(0, -1)) obj = obj[part] = isPlain(obj[part]) ? obj[part] : {};
            const last = parts.at(-1);
            obj[last] = resolve(value, obj[last]);
        }
        docs.set(ref.path, current);
    }

    function docRef(collectionPath, id) {
        const ref = {
            id,
            path: `${collectionPath}/${id}`,
            get: async () => snapshot(ref),
            set: async (data, opts) => { checkWrite(); applySet(ref, data, opts); },
            update: async data => { checkWrite(); applyUpdate(ref, data); },
            create: async data => {
                checkWrite();
                if (docs.has(ref.path)) {
                    const err = new Error('6 ALREADY_EXISTS'); err.code = 6; throw err;
                }
                applySet(ref, data);
            },
            delete: async () => { checkWrite(); docs.delete(ref.path); },
            collection: name => collection(`${ref.path}/${name}`),
        };
        return ref;
    }

    function query(collectionPath, filters = [], order = null, max = Infinity) {
        const compare = { '==': (a, b) => a === b, '>=': (a, b) => a >= b, '>': (a, b) => a > b, '<': (a, b) => a < b, '<=': (a, b) => a <= b };
        return {
            where: (field, op, value) => query(collectionPath, [...filters, { field, op, value }], order, max),
            orderBy: (field, dir = 'asc') => query(collectionPath, filters, { field, dir }, max),
            limit: n => query(collectionPath, filters, order, n),
            async get() {
                let rows = [...docs.entries()]
                    .filter(([path]) => path.startsWith(`${collectionPath}/`) && !path.slice(collectionPath.length + 1).includes('/'))
                    .map(([path]) => snapshot(docRef(collectionPath, path.slice(collectionPath.length + 1))))
                    .filter(snap => filters.every(({ field, op, value }) => compare[op](snap.data()[field], value)));
                if (order) {
                    const sign = order.dir === 'desc' ? -1 : 1;
                    rows.sort((a, b) => sign * ((a.data()[order.field] ?? 0) - (b.data()[order.field] ?? 0)));
                }
                rows = rows.slice(0, max);
                return { docs: rows, empty: rows.length === 0, size: rows.length, forEach: cb => rows.forEach(cb) };
            },
        };
    }

    function collection(path) {
        return {
            ...query(path),
            doc: id => docRef(path, id ?? `auto${++autoId}`),
        };
    }

    const db = {
        collection,
        async getAll(...refs) {
            return refs.map(snapshot);
        },
        batch() {
            const ops = [];
            return {
                set: (ref, data, opts) => ops.push(() => applySet(ref, data, opts)),
                update: (ref, data) => ops.push(() => applyUpdate(ref, data)),
                delete: ref => ops.push(() => docs.delete(ref.path)),
                async commit() {
                    checkWrite();
                    // tutto o niente, come Firestore: prima su una copia
                    const backup = new Map(docs);
                    try {
                        ops.forEach(op => op());
                    } catch (err) {
                        docs.clear();
                        backup.forEach((v, k) => docs.set(k, v));
                        throw err;
                    }
                },
            };
        },
        async runTransaction(fn) {
            const ops = [];
            const tx = {
                get: async ref => snapshot(ref),
                set: (ref, data, opts) => ops.push(() => applySet(ref, data, opts)),
                update: (ref, data) => ops.push(() => applyUpdate(ref, data)),
            };
            const result = await fn(tx);
            checkWrite();
            ops.forEach(op => op());
            return result;
        },
    };

    const FieldValue = {
        increment: n => ({ [INCREMENT]: n }),
        serverTimestamp: () => ({ [SERVER_TIME]: true }),
    };

    const admin = {
        apps: [],
        initializeApp() { admin.apps.push({}); },
        credential: { cert: () => ({}) },
        firestore: Object.assign(() => db, { FieldValue }),
    };

    return { admin, db, docs, state };
}

module.exports = { createFakeFirestore };
