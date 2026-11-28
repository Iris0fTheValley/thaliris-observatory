import { resolveObservatoryHome } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getNodeValue, parseTree, type Node, type ParseError } from 'jsonc-parser';

export const managedManifestPath = () => path.join(os.homedir(), '.gemini/config/sidecars/thaliris-wish-relay/sidecar.json');

export function readLocalObject(file: string) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return;
    const errors: ParseError[] = [];
    const tree = parseTree(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), errors);
    if (!tree || tree.type !== 'object' || errors.length) return;
    const valid = (node: Node): boolean => {
      const children = node.children ?? [];
      if (node.type === 'object' && new Set(children.map(child => child.children?.[0].value)).size !== children.length) return false;
      return children.every(valid);
    };
    return valid(tree) ? getNodeValue(tree) : undefined;
  } catch { return undefined; }
}

export function resolveWebhookSecret(home = resolveObservatoryHome(), manifest = managedManifestPath()): string | undefined {
  const value = (v: unknown) => typeof v === 'string' && v.trim() ? v : undefined;
  return value(process.env.WISH_WAKE_WEBHOOK_SECRET) ??
    value(readLocalObject(path.join(home, 'wish-secrets.json'))?.wish_wake_webhook_secret) ??
    value(readLocalObject(manifest)?.env?.WISH_WAKE_WEBHOOK_SECRET);
}
