import { ProtectionSetting, ProtectionStorage } from '../../../deployment/protectionSetting';

/** Stored values two windows share, as the real stores are. */
class SharedStores {
  record: string | undefined;
  marker = false;
  failReading = false;
  log: string[] = [];

  storage(): ProtectionStorage {
    return {
      readRecord: async () => {
        if (this.failReading) {
          throw new Error('keychain locked');
        }
        return this.record;
      },
      writeRecord: async text => { this.record = text; this.log.push(`record ${JSON.parse(text).enabled}`); },
      readMarker: () => this.marker,
      writeMarker: async on => { this.marker = on; this.log.push(`marker ${on}`); },
    };
  }
}

describe('ProtectionSetting (feature 45, M2)', () => {
  let stores: SharedStores;
  let now: number;
  const open = (): ProtectionSetting => new ProtectionSetting(stores.storage(), () => now);

  beforeEach(() => {
    stores = new SharedStores();
    now = 1_000_000;
  });

  it('is off when nothing was ever stored', async () => {
    await expect(open().status()).resolves.toEqual({ on: false, damaged: false });
  });

  it('is on after turning it on, also in another window, and off again after turning it off', async () => {
    await open().turnOn();
    await expect(open().status()).resolves.toEqual({ on: true, damaged: false });
    await open().turnOff();
    await expect(open().status()).resolves.toEqual({ on: false, damaged: false });
  });

  it('writes in an order that leaves it on when it is interrupted', async () => {
    const setting = open();
    await setting.turnOn();
    await setting.turnOff();
    expect(stores.log).toEqual(['record true', 'marker true', 'marker false', 'record false']);
  });

  describe('one of the two stores is missing or damaged', () => {
    beforeEach(async () => { await open().turnOn(); });

    it.each([
      ['the record is gone', () => { stores.record = undefined; }],
      ['the record is not JSON', () => { stores.record = '{'; }],
      ['the record has an unknown version', () => { stores.record = JSON.stringify({ version: 99, enabled: false }); }],
      ['the record says off', () => { stores.record = JSON.stringify({ version: 1, enabled: false }); }],
      ['the record cannot be read', () => { stores.failReading = true; }],
    ])('stays on, as damaged, when %s', async (_case, damage) => {
      damage();
      await expect(open().status()).resolves.toEqual({ on: true, damaged: true });
    });

    it('stays on when only the marker is gone', async () => {
      stores.marker = false;
      await expect(open().status()).resolves.toEqual({ on: true, damaged: false });
    });

    it('is repaired by turning it on again, without the old consents', async () => {
      await open().update(record => { record.automaticUploadConsent = 'digest'; });
      stores.record = '{';
      await open().turnOn();
      await expect(open().status()).resolves.toEqual({ on: true, damaged: false });
      expect((await open().record()).automaticUploadConsent).toBeUndefined();
    });
  });

  it.each([
    ['unreadable', () => { stores.failReading = true; }],
    ['damaged', () => { stores.record = '{'; }],
  ])('a %s record does not switch it on for someone who never did', async (_case, damage) => {
    damage();
    await expect(open().status()).resolves.toEqual({ on: false, damaged: false });
  });

  it('sees a change made in another window after a moment, and at once when asked afresh', async () => {
    const here = open();
    await here.status();
    await open().turnOn();
    await expect(here.status()).resolves.toMatchObject({ on: false });
    await expect(here.status({ fresh: true })).resolves.toMatchObject({ on: true });
    await open().turnOff();
    now += 2001;
    await expect(here.status()).resolves.toMatchObject({ on: false });
  });

  it('tells listeners when this window changes it', async () => {
    const setting = open();
    const seen: boolean[] = [];
    setting.onDidChange(() => { seen.push(true); });
    await setting.turnOn();
    await setting.turnOff();
    expect(seen).toHaveLength(2);
  });

  it('keeps every consent when two are stored at the same time', async () => {
    const setting = open();
    await Promise.all([
      setting.update(record => { record.plainFtpCredentials = [...(record.plainFtpCredentials ?? []), 'a']; }),
      setting.update(record => { record.plainFtpCredentials = [...(record.plainFtpCredentials ?? []), 'b']; }),
    ]);
    expect((await setting.record()).plainFtpCredentials).toEqual(['a', 'b']);
  });

  it('turning it off forgets the consents', async () => {
    const setting = open();
    await setting.turnOn();
    await setting.update(record => { record.automaticUploadConsent = 'digest'; record.plainFtpCredentials = ['a']; });
    await setting.turnOff();
    await setting.turnOn();
    const record = await setting.record();
    expect([record.automaticUploadConsent, record.plainFtpCredentials]).toEqual([undefined, undefined]);
  });

  it('a consent cannot be stored in a record that cannot be read', async () => {
    stores.failReading = true;
    await expect(open().update(record => { record.automaticUploadConsent = 'digest'; })).rejects.toThrow('keychain locked');
  });
});
