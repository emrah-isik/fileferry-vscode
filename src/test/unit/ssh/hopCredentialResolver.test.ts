import { createHopCredentialResolver } from '../../../ssh/hopCredentialResolver';

const bastion = { id: 'hop-1', name: 'Bastion', host: 'bastion.example', port: 22, username: 'jump', authMethod: 'password' as const };

describe('createHopCredentialResolver (register C-15)', () => {
  it('returns the credential with its secret', async () => {
    const resolve = createHopCredentialResolver({
      getAll: async () => [bastion],
      getWithSecret: async () => ({ ...bastion, password: 'secret' }),
    });
    expect(await resolve('hop-1')).toEqual({ ...bastion, password: 'secret' });
  });

  it('returns null only for a credential that no longer exists', async () => {
    const getWithSecret = jest.fn();
    const resolve = createHopCredentialResolver({ getAll: async () => [], getWithSecret });
    expect(await resolve('hop-1')).toBeNull();
    expect(getWithSecret).not.toHaveBeenCalled();
  });

  it('passes on why an existing credential could not be used', async () => {
    const resolve = createHopCredentialResolver({
      getAll: async () => [bastion],
      getWithSecret: async () => { throw new Error('Credential "Bastion" was changed outside FileFerry'); },
    });
    await expect(resolve('hop-1')).rejects.toThrow('changed outside FileFerry');
  });
});
