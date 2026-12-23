
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import type {
    ComponentInstance,
    FiberCommitDump,
    SerializedProp,
} from './react-fiber-types';

// ---------------------------------------------------------
// Configuration
// ---------------------------------------------------------

const enabled = process.env.GRAFANA_FIBER_DUMP === '1';

const outputFile =
    process.env.GRAFANA_FIBER_OUTPUT ??
    path.resolve(
        process.cwd(),
        'scripts/jest/artifacts/react-fiber-dumps/components.jsonl'
    );

// ---------------------------------------------------------
// Identity tracking
// ---------------------------------------------------------

const objectIds = new WeakMap<object, number>();

// A Fiber and its alternate represent the same logical
// component instance across React updates.
const fiberIds = new WeakMap<object, number>();

let nextObjectId = 1;
let nextFiberId = 1;
let commitNumber = 0;

function getObjectId(value: object): number {
    let id = objectIds.get(value);

    if (id === undefined) {
        id = nextObjectId++;
        objectIds.set(value, id);
    }

    return id;
}

function getFiberId(fiber: any): number {
    let id =
        fiberIds.get(fiber) ??
        (fiber.alternate
            ? fiberIds.get(fiber.alternate)
            : undefined);

    if (id === undefined) {
        id = nextFiberId++;
    }

    fiberIds.set(fiber, id);

    if (fiber.alternate) {
        fiberIds.set(fiber.alternate, id);
    }

    return id;
}

// ---------------------------------------------------------
// Prop serialization
// ---------------------------------------------------------

const sensitivePropPattern =
    /password|secret|token|authorization|cookie|api.?key/i;

function serializeProp(
    name: string,
    value: unknown
): SerializedProp {
    if (sensitivePropPattern.test(name)) {
        return {
            kind: 'redacted',
            fingerprint: 'redacted',
        };
    }

    if (value === null) {
        return {
            kind: 'null',
            fingerprint: 'null',
            preview: null,
        };
    }

    if (value === undefined) {
        return {
            kind: 'undefined',
            fingerprint: 'undefined',
        };
    }

    const type = typeof value;

    if (
        type === 'string' ||
        type === 'number' ||
        type === 'boolean' ||
        type === 'bigint'
    ) {
        const fingerprint = `${type}:${String(value)}`;

        return {
            kind: type,
            fingerprint,
            preview:
                type === 'string'
                    ? String(value).slice(0, 120)
                    : String(value),
        };
    }

    if (type === 'function') {
        const fn = value as Function;
        const id = getObjectId(fn);

        return {
            kind: 'function',
            fingerprint: `function:${id}`,
            objectId: id,
            preview: fn.name || '<anonymous>',
        };
    }

    if (type === 'object') {
        const object = value as object;
        const id = getObjectId(object);

        // Do not recursively serialize arbitrary objects.
        // Grafana props can contain large and cyclic models.

        const isArray = Array.isArray(object);

        const isReactElement =
            '$$typeof' in object &&
            (object as any).props !== undefined;

        if (isReactElement) {
            const element = object as any;

            return {
                kind: 'react-element',
                fingerprint: `object:${id}`,
                objectId: id,
                preview: {
                    type:
                        typeof element.type === 'string'
                            ? element.type
                            : element.type?.displayName ??
                            element.type?.name ??
                            'Component',
                    key: element.key,
                },
            };
        }

        return {
            kind: isArray ? 'array' : 'object',
            fingerprint: `object:${id}`,
            objectId: id,
            preview: isArray
                ? `Array(${(object as unknown[]).length})`
                : Object.keys(object).slice(0, 20),
        };
    }

    return {
        kind: 'unknown',
        fingerprint: String(value),
    };
}

function serializeProps(props: any): Record<string, SerializedProp> {
    const result: Record<string, SerializedProp> = {};

    if (!props || typeof props !== 'object') {
        return result;
    }

    for (const key of Object.keys(props)) {
        result[key] = serializeProp(key, props[key]);
    }

    return result;
}

// ---------------------------------------------------------
// Component identification
// ---------------------------------------------------------

function getComponentName(fiber: any): string | null {
    const type = fiber.type ?? fiber.elementType;

    if (!type || typeof type === 'string') {
        return null;
    }

    if (typeof type === 'function') {
        return type.displayName || type.name || 'Anonymous';
    }

    if (typeof type === 'object') {
        // React.memo and React.forwardRef wrappers.
        if (type.displayName) {
            return type.displayName;
        }

        if (type.render) {
            return (
                type.render.displayName ||
                type.render.name ||
                'ForwardRef'
            );
        }

        if (type.type) {
            return (
                type.type.displayName ||
                type.type.name ||
                'Memo'
            );
        }
    }

    return null;
}

function getSource(fiber: any) {
    const source = fiber._debugSource;

    if (!source) {
        return undefined;
    }

    return {
        fileName: source.fileName,
        lineNumber: source.lineNumber,
        columnNumber: source.columnNumber,
    };
}

// ---------------------------------------------------------
// Fiber traversal
// ---------------------------------------------------------

function collectFiberTree(rootFiber: any): ComponentInstance[] {
    const components: ComponentInstance[] = [];

    function visitChildren(
        firstChild: any,
        parentId: number | null
    ) {
        let fiber = firstChild;

        while (fiber) {
            const name = getComponentName(fiber);

            let childParentId = parentId;

            if (name !== null) {
                const id = getFiberId(fiber);

                components.push({
                    id,
                    name,
                    parentId,
                    fiberTag: fiber.tag,
                    source: getSource(fiber),
                    props: serializeProps(fiber.memoizedProps),
                });

                childParentId = id;
            }

            // Recurse into children, retaining the nearest
            // component ancestor as the parent.
            if (fiber.child) {
                visitChildren(fiber.child, childParentId);
            }

            fiber = fiber.sibling;
        }
    }

    if (rootFiber?.child) {
        visitChildren(rootFiber.child, null);
    }

    return components;
}

// ---------------------------------------------------------
// Test metadata
// ---------------------------------------------------------

function getTestMetadata() {
    try {
        const expectGlobal = (globalThis as any).expect;
        const state = expectGlobal?.getState?.();

        return {
            testName: state?.currentTestName ?? null,
            testPath: state?.testPath ?? null,
        };
    } catch {
        return {
            testName: null,
            testPath: null,
        };
    }
}

// ---------------------------------------------------------
// Dump output
// ---------------------------------------------------------

function writeDump(dump: FiberCommitDump) {
    try {
        mkdirSync(path.dirname(outputFile), {
            recursive: true,
        });

        appendFileSync(
            outputFile,
            JSON.stringify(dump) + '\n',
            'utf8'
        );
    } catch (error) {
        console.error(
            '[React Fiber instrumentation] Failed to write dump:',
            error
        );
    }
}

// ---------------------------------------------------------
// DevTools hook
// ---------------------------------------------------------

function installReactDevToolsHook() {
    const global = globalThis as any;

    const existingHook =
        global.__REACT_DEVTOOLS_GLOBAL_HOOK__;

    if (existingHook) {
        console.warn(
            '[React Fiber instrumentation] Existing DevTools hook found. ' +
            'The instrumentation will wrap its commit callback.'
        );

        const originalCommit =
            existingHook.onCommitFiberRoot;

        existingHook.onCommitFiberRoot = function (
            rendererId: number,
            root: any,
            ...args: any[]
        ) {
            try {
                console.log('[Fiber] Existing hook commit intercepted');
                captureCommit(rendererId, root);
            } finally {
                originalCommit?.call(
                    this,
                    rendererId,
                    root,
                    ...args
                );
            }
        };

        return;
    }

    console.log('[Fiber] Installing new hook');

    let nextRendererId = 1;

    const renderers = new Map<number, any>();

    const hook = {
        myHook: 1,
        supportsFiber: true,
        renderers,

        inject(renderer: any) {
            const rendererId = nextRendererId++;

            // console.log('[Fiber] Renderer injected:', rendererId);
            // console.log('[Fiber] Renderer version:', renderer.version);
            renderers.set(rendererId, renderer);

            return rendererId;
        },

        onCommitFiberRoot(
            rendererId: number,
            root: any, priority: number, didError: number
        ) {
            //console.log('[Fiber] Commit received:', rendererId);
            // console.log('[Fiber] COMMIT CALLBACK REACHED', {
            //     rendererId,
            //     hasRoot: !!root,
            //     hasCurrent: !!root?.current,
            //     priority,
            //     didError,
            // });
            captureCommit(rendererId, root);
        },

        onCommitFiberUnmount() { },

        onPostCommitFiberRoot() { },

        onScheduleFiberRoot() { },

        getFiberRoots() {
            return new Set();
        },
    };

    global.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
}

function captureCommit(rendererId: number, root: any) {

    //console.log('Capturing commit', rendererId, root.current)
    if (!enabled) {
        return;
    }

    try {
        const components = collectFiberTree(root.current);

        const metadata = getTestMetadata();

        const dump: FiberCommitDump = {
            timestamp: new Date().toISOString(),
            testName: metadata.testName,
            testPath: metadata.testPath,
            rendererId,
            commitNumber: ++commitNumber,
            components,
        };

        writeDump(dump);
    } catch (error) {
        console.error(
            '[React Fiber instrumentation] Commit capture failed:',
            error
        );
    }
}

// ---------------------------------------------------------
// Initialization
// ---------------------------------------------------------

installReactDevToolsHook();

console.info(
    '[React Fiber instrumentation] Installed.',
    enabled ? `Output: ${outputFile}` : 'Dumping disabled.'
);
