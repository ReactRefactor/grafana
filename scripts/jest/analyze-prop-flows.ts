
#!/usr/bin/env node

/**
 * Find likely prop-forwarding / prop-drilling candidates in React Fiber JSONL dumps.
 *
 * Usage:
 *   yarn add -D tsx
 *   yarn tsx scripts/jest/analyze-prop-flows.ts
 *   yarn tsx scripts/jest/analyze-prop-flows.ts artifacts/react-fiber-dumps/components.jsonl
 *   yarn tsx scripts/jest/analyze-prop-flows.ts dump.jsonl --top 30 --min-depth 2
 *   yarn tsx scripts/jest/analyze-prop-flows.ts dump.jsonl --include-children --out report.json
 *
 * This is runtime evidence only. It cannot tell whether a component actually
 * consumes a prop or simply forwards it; use source/AST analysis for that.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

type SerializedValue = {
  kind?: string;
  fingerprint?: string;
  objectId?: number;
  preview?: unknown;
};

type ComponentRecord = {
  id: number | string;
  name: string;
  parentId?: number | string | null;
  fiberTag?: number;
  props?: Record<string, SerializedValue | unknown>;
  source?: unknown;
  debugSource?: unknown;
};

type CommitRecord = {
  timestamp?: string;
  testName?: string;
  testPath?: string;
  rendererId?: number;
  commitNumber?: number;
  components?: ComponentRecord[];
  [key: string]: unknown;
};

type CliOptions = {
  input: string;
  output: string;
  top: number;
  minDepth: number;
  includeChildren: boolean;
  minCommits: number;
};

type PathNode = {
  id: number | string;
  name: string;
  depth: number;
  propPreview?: unknown;
};

type Candidate = {
  testPath: string;
  testName: string;
  propName: string;
  fingerprint: string;
  kind: string;
  objectId?: number;
  sourceComponent: string;
  destinationComponent: string;
  path: PathNode[];
  componentDepth: number;
  intermediateComponentCount: number;
  samePropIntermediateCount: number;
  commits: number;
  firstSeen?: string;
  lastSeen?: string;
  examples: Array<{
    commitNumber?: number;
    timestamp?: string;
    sourceInstanceId: number | string;
    destinationInstanceId: number | string;
  }>;
};

type Report = {
  generatedAt: string;
  input: string;
  options: Omit<CliOptions, 'input' | 'output'>;
  stats: {
    linesRead: number;
    validCommits: number;
    malformedLines: number;
    commitsWithComponents: number;
    emptyCommits: number;
    totalComponentInstances: number;
    distinctTests: number;
    distinctCandidates: number;
  };
  emptyCommitExamples: Array<{
    testName?: string;
    testPath?: string;
    commitNumber?: number;
    timestamp?: string;
  }>;
  candidates: Candidate[];
};

function parseArgs(argv: string[]): CliOptions {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }

    const [rawKey, inlineValue] = arg.slice(2).split('=', 2);

    if (inlineValue !== undefined) {
      flags.set(rawKey, inlineValue);
    } else if (rawKey === 'include-children') {
      flags.set(rawKey, true);
    } else {
      const next = argv[i + 1];

      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for --${rawKey}`);
      }

      flags.set(rawKey, next);
      i += 1;
    }
  }

  const numberFlag = (key: string, fallback: number): number => {
    const raw = flags.get(key);

    if (raw === undefined) {
      return fallback;
    }

    const value = Number(raw);

    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`--${key} must be a non-negative number`);
    }

    return value;
  };

  const input = path.resolve(
    positional[0] ?? 'artifacts/react-fiber-dumps/components.jsonl'
  );

  const output = path.resolve(
    String(
      flags.get('out') ??
      'artifacts/react-fiber-dumps/prop-flows.json'
    )
  );

  return {
    input,
    output,
    top: numberFlag('top', 25),
    minDepth: numberFlag('min-depth', 2),
    minCommits: numberFlag('min-commits', 1),
    includeChildren: flags.get('include-children') === true,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function asSerializedValue(
  value: unknown
): SerializedValue | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  if (typeof value.fingerprint !== 'string') {
    return undefined;
  }

  return value as SerializedValue;
}

function isReferenceLike(value: SerializedValue): boolean {
  const kind = value.kind ?? '';

  return (
    kind === 'object' ||
    kind === 'function' ||
    kind === 'array' ||
    kind === 'react-element'
  );
}

function getIdentity(value: SerializedValue): string | undefined {
  if (typeof value.fingerprint === 'string') {
    return value.fingerprint;
  }

  if (typeof value.objectId === 'number') {
    return `${value.kind ?? 'reference'}:${value.objectId}`;
  }

  return undefined;
}

function componentMap(
  components: ComponentRecord[]
): Map<string, ComponentRecord> {
  return new Map(
    components.map((component) => [
      String(component.id),
      component,
    ])
  );
}

function buildAncestors(
  component: ComponentRecord,
  byId: Map<string, ComponentRecord>
): ComponentRecord[] {
  const ancestors: ComponentRecord[] = [];
  const seen = new Set<string>();

  let parentId = component.parentId;

  while (parentId !== null && parentId !== undefined) {
    const key = String(parentId);

    // Protect against malformed or cyclic input.
    if (seen.has(key)) {
      break;
    }

    seen.add(key);

    const parent = byId.get(key);

    if (!parent) {
      break;
    }

    ancestors.unshift(parent);
    parentId = parent.parentId;
  }

  return ancestors;
}

function candidateKey(
  testPath: string,
  propName: string,
  fingerprint: string,
  sourceName: string,
  destinationName: string,
  pathNames: string[]
): string {
  return JSON.stringify([
    testPath,
    propName,
    fingerprint,
    sourceName,
    destinationName,
    pathNames,
  ]);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(options.input)) {
    throw new Error(
      `Input file does not exist: ${options.input}`
    );
  }

  const aggregate = new Map<string, Candidate>();

  const emptyCommitExamples: Report['emptyCommitExamples'] = [];
  const testPaths = new Set<string>();

  let linesRead = 0;
  let validCommits = 0;
  let malformedLines = 0;
  let commitsWithComponents = 0;
  let emptyCommits = 0;
  let totalComponentInstances = 0;

  const input = fs.createReadStream(options.input, {
    encoding: 'utf8',
  });

  const lines = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  for await (const line of lines) {
    if (!line.trim()) {
      continue;
    }

    linesRead += 1;

    let commit: CommitRecord;

    try {
      commit = JSON.parse(line) as CommitRecord;

      if (
        !isRecord(commit) ||
        !Array.isArray(commit.components)
      ) {
        throw new Error(
          'Expected a JSON object with a components array'
        );
      }
    } catch (error) {
      malformedLines += 1;

      if (malformedLines <= 5) {
        process.stderr.write(
          `Skipping malformed line ${linesRead}: ${
            (error as Error).message
          }\n`
        );
      }

      continue;
    }

    validCommits += 1;

    const components = commit.components;
    const testPath = commit.testPath ?? '<unknown test path>';
    const testName = commit.testName ?? '<unknown test>';

    testPaths.add(testPath);

    if (components.length === 0) {
      emptyCommits += 1;

      if (emptyCommitExamples.length < 20) {
        emptyCommitExamples.push({
          testName: commit.testName,
          testPath: commit.testPath,
          commitNumber: commit.commitNumber,
          timestamp: commit.timestamp,
        });
      }

      continue;
    }

    commitsWithComponents += 1;
    totalComponentInstances += components.length;

    const byId = componentMap(components);

    const componentDepths = new Map<string, number>();

    const getDepth = (
      component: ComponentRecord
    ): number => {
      const key = String(component.id);
      const cached = componentDepths.get(key);

      if (cached !== undefined) {
        return cached;
      }

      const depth = buildAncestors(component, byId).length;

      componentDepths.set(key, depth);

      return depth;
    };

    for (const destination of components) {
      const destinationProps = destination.props ?? {};
      const ancestors = buildAncestors(destination, byId);

      for (const [propName, rawValue] of Object.entries(
        destinationProps
      )) {
        if (
          propName === 'children' &&
          !options.includeChildren
        ) {
          continue;
        }

        const value = asSerializedValue(rawValue);

        if (!value || !isReferenceLike(value)) {
          continue;
        }

        const fingerprint = getIdentity(value);

        if (!fingerprint) {
          continue;
        }

        // Find ancestors that carry the same prop identity.
        const matchingAncestors = ancestors.filter(
          (ancestor) => {
            const ancestorValue = asSerializedValue(
              ancestor.props?.[propName]
            );

            return Boolean(
              ancestorValue &&
              isReferenceLike(ancestorValue) &&
              getIdentity(ancestorValue) === fingerprint
            );
          }
        );

        if (matchingAncestors.length === 0) {
          continue;
        }

        // Use the outermost matching ancestor as the source.
        const source = matchingAncestors[0];

        const sourceDepth = getDepth(source);
        const destinationDepth = getDepth(destination);

        const componentDepth =
          destinationDepth - sourceDepth;

        if (componentDepth < options.minDepth) {
          continue;
        }

        const pathComponents = [
          source,
          ...ancestors.filter((ancestor) => {
            const depth = getDepth(ancestor);

            return (
              depth > sourceDepth &&
              depth < destinationDepth
            );
          }),
          destination,
        ];

        const path: PathNode[] = pathComponents.map(
          (component) => {
            const prop = asSerializedValue(
              component.props?.[propName]
            );

            return {
              id: component.id,
              name: component.name,
              depth: getDepth(component),
              propPreview: prop?.preview,
            };
          }
        );

        const kind = value.kind ?? 'reference';

        const key = candidateKey(
          testPath,
          propName,
          fingerprint,
          source.name,
          destination.name,
          path.map((node) => node.name)
        );

        const existing = aggregate.get(key);

        if (existing) {
          existing.commits += 1;
          existing.lastSeen =
            commit.timestamp ?? existing.lastSeen;

          if (existing.examples.length < 5) {
            existing.examples.push({
              commitNumber: commit.commitNumber,
              timestamp: commit.timestamp,
              sourceInstanceId: source.id,
              destinationInstanceId: destination.id,
            });
          }
        } else {
          aggregate.set(key, {
            testPath,
            testName,
            propName,
            fingerprint,
            kind,
            objectId: value.objectId,
            sourceComponent: source.name,
            destinationComponent: destination.name,
            path,
            componentDepth,
            intermediateComponentCount: Math.max(
              0,
              componentDepth - 1
            ),
            samePropIntermediateCount: Math.max(
              0,
              matchingAncestors.length - 1
            ),
            commits: 1,
            firstSeen: commit.timestamp,
            lastSeen: commit.timestamp,
            examples: [
              {
                commitNumber: commit.commitNumber,
                timestamp: commit.timestamp,
                sourceInstanceId: source.id,
                destinationInstanceId: destination.id,
              },
            ],
          });
        }
      }
    }
  }

  const candidates = [...aggregate.values()]
    .filter(
      (candidate) =>
        candidate.commits >= options.minCommits
    )
    .sort((a, b) => {
      return (
        b.componentDepth - a.componentDepth ||
        b.samePropIntermediateCount -
          a.samePropIntermediateCount ||
        b.commits - a.commits ||
        a.propName.localeCompare(b.propName)
      );
    });

  const report: Report = {
    generatedAt: new Date().toISOString(),
    input: options.input,
    options: {
      top: options.top,
      minDepth: options.minDepth,
      minCommits: options.minCommits,
      includeChildren: options.includeChildren,
    },
    stats: {
      linesRead,
      validCommits,
      malformedLines,
      commitsWithComponents,
      emptyCommits,
      totalComponentInstances,
      distinctTests: testPaths.size,
      distinctCandidates: candidates.length,
    },
    emptyCommitExamples,
    candidates,
  };

  fs.mkdirSync(
    path.dirname(options.output),
    { recursive: true }
  );

  fs.writeFileSync(
    options.output,
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8'
  );

  console.log('\nReact prop-flow analysis');
  console.log('========================');

  console.log(`Input:                    ${options.input}`);
  console.log(`JSONL records:            ${linesRead}`);
  console.log(`Valid commits:            ${validCommits}`);
  console.log(
    `Commits with components:  ${commitsWithComponents}`
  );
  console.log(`Empty commits:            ${emptyCommits}`);
  console.log(`Malformed lines:          ${malformedLines}`);
  console.log(
    `Component instances:      ${totalComponentInstances}`
  );
  console.log(`Tests:                    ${testPaths.size}`);
  console.log(`Candidates:               ${candidates.length}`);
  console.log(`Report:                   ${options.output}`);

  const shown = candidates.slice(0, options.top);

  if (shown.length === 0) {
    console.log(
      '\nNo candidates matched the current filters.'
    );
  } else {
    console.log(`\nTop ${shown.length} candidates`);
    console.log('--------------------------');

    shown.forEach((candidate, index) => {
      const chain = candidate.path
        .map((node) => node.name)
        .join(' -> ');

      console.log(
        `\n${index + 1}. ${candidate.propName} ` +
        `(${candidate.kind}, ${candidate.fingerprint})`
      );

      console.log(
        `   ${candidate.sourceComponent} -> ` +
        `${candidate.destinationComponent}`
      );

      console.log(`   Path: ${chain}`);

      console.log(
        `   Intermediate components: ` +
        `${candidate.intermediateComponentCount}; ` +
        `same-prop intermediates: ` +
        `${candidate.samePropIntermediateCount}; ` +
        `observed commits: ${candidate.commits}`
      );

      console.log(`   Test: ${candidate.testPath}`);
    });
  }

  if (emptyCommits > 0) {
    console.log(
      `\nNote: ${emptyCommits} empty commits were retained ` +
      'in report metadata. They may represent unmounts or ' +
      'commits with no traversable component instances.'
    );
  }

  console.log(
    '\nInterpretation: repeated identity is evidence of ' +
    'prop propagation, not proof of unnecessary prop drilling. ' +
    'Inspect each intermediate component to determine whether ' +
    'it consumes or forwards the prop.'
  );
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : error
  );

  process.exitCode = 1;
});
