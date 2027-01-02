import { ProjectConfig, ProjectServer } from '../models/ProjectConfig';
import { resolveUploadOnSave } from '../services/uploadOnSaveResolution';
import { DialogText, destinationText, shortened } from './approvalText';
import { digestOf } from './canonical';
import { Destination } from './destination';
import { ProtectionSetting } from './protectionSetting';

/** What uploads by itself, and where to. This is what a user agrees to, not single files. */
export interface AutomaticUploadRule {
  serverName: string;
  destination: Destination;
  rootPath: string;
  uploadOnSave: boolean;
  /** Empty when watching is off. */
  watchPatterns: string[];
  mappings: ProjectServer['mappings'];
  excludedPaths: string[];
  serverId: string;
}

export function automaticUploadRule(
  config: ProjectConfig, serverName: string, server: ProjectServer, destination: Destination
): AutomaticUploadRule {
  return {
    serverId: server.id,
    serverName,
    destination,
    rootPath: server.rootPath,
    uploadOnSave: resolveUploadOnSave(config, server).enabled,
    watchPatterns: config.watch?.enabled ? config.watch.patterns : [],
    mappings: server.mappings,
    excludedPaths: server.excludedPaths,
  };
}

/** The same for the same rule. The server's name is only a label. */
export function ruleDigest({ serverName: _name, ...rule }: AutomaticUploadRule): string {
  return digestOf(rule);
}

const MAX_LISTED = 5;

export function automaticUploadText(rule: AutomaticUploadRule): DialogText {
  const listed = (label: string, values: string[]): string[] => (values.length === 0 ? [] : [
    `${label}: ${values.slice(0, MAX_LISTED).map(value => shortened(value, 45)).join(', ')}${
      values.length > MAX_LISTED ? ` and ${values.length - MAX_LISTED} more` : ''}`,
  ]);
  return {
    message: `FileFerry: upload to "${shortened(rule.serverName, 40)}" automatically?`,
    detail: [
      destinationText(rule.destination),
      `Root path: ${shortened(rule.rootPath, 49)}`,
      '',
      ...(rule.uploadOnSave ? ['Every file you save in this workspace'] : []),
      ...listed('Every changed file matching', rule.watchPatterns),
      ...listed('Folders', rule.mappings.map(mapping => mapping.localPath)),
      ...listed('Not uploaded', rule.excludedPaths),
      '',
      'They upload without asking, including changes',
      'written by AI agents and other tools.',
    ].join('\n'),
  };
}

export type AutomaticUploadVerdict =
  /** Protection is off. `changedOutside`: the rule is not the one FileFerry saw last. */
  | { state: 'free'; changedOutside: boolean }
  | { state: 'approved' }
  | { state: 'paused' };

/** Remembers which automatic-upload rule was approved, or last seen while protection is off. */
export class AutomaticUploadConsents {
  constructor(private readonly setting: ProtectionSetting) {}

  async verdict(rule: AutomaticUploadRule): Promise<AutomaticUploadVerdict> {
    const digest = ruleDigest(rule);
    const status = await this.setting.status();
    if (status.on) {
      const approved = !status.damaged && (await this.setting.record().catch(() => null))?.automaticUploadConsent === digest;
      return { state: approved ? 'approved' : 'paused' };
    }
    // Only a notice hangs on this, so a keychain that fails changes nothing.
    try {
      const seen = (await this.setting.record()).automaticUploadSeen;
      if (seen !== digest) {
        await this.setting.update(record => { record.automaticUploadSeen = digest; });
      }
      return { state: 'free', changedOutside: seen !== undefined && seen !== digest };
    } catch {
      return { state: 'free', changedOutside: false };
    }
  }

  /** The user agreed in the approval dialog. */
  approve(rule: AutomaticUploadRule): Promise<void> {
    return this.setting.update(record => { record.automaticUploadConsent = ruleDigest(rule); });
  }

  /**
   * For a change made through FileFerry itself. With `keepConsent`, for one
   * that no command can make, the consent moves along, but only if it was good
   * just before. Otherwise such a change would also accept what an agent wrote
   * there earlier (M2-6).
   */
  async followChange<Result>(
    currentRule: () => Promise<AutomaticUploadRule | null>, change: () => Promise<Result>, options: { keepConsent: boolean }
  ): Promise<Result> {
    const before = await currentRule().catch(() => null);
    const record = await this.setting.record().catch(() => null);
    const digestBefore = before && ruleDigest(before);
    const result = await change();
    const after = await currentRule().catch(() => null);
    const digestAfter = after && ruleDigest(after);
    if (digestBefore !== null && digestAfter !== null && digestBefore !== digestAfter && record) {
      await this.setting.update(stored => {
        if (options.keepConsent && stored.automaticUploadConsent === digestBefore) {
          stored.automaticUploadConsent = digestAfter;
        }
        if (stored.automaticUploadSeen === digestBefore) {
          stored.automaticUploadSeen = digestAfter;
        }
      }).catch(() => undefined);
    }
    return result;
  }
}
