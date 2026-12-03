jest.mock('../utils/mails', () => ({}));

// Keep the installed auth mixin and its action names, with an in-process auth client.
jest.mock('biip-auth-nodejs', () => () => ({
  app: () => ({}),
  login: () => ({ token: 'member' }),
  refreshToken: () => ({ token: 'refreshed' }),
  evartai: {
    sign: () => ({ signed: true }),
    login: () => ({ token: 'member' }),
  },
  setToken: (token: string) => ({
    users: {
      me: () => mockAuthUsers[token],
      getOne: () => ({ groups: [{ id: syncGroupId, name: 'Login sync', role: 'ADMIN' }] }),
      invite: mockInvite,
      assignToGroup: mockAssignToGroup,
      unassignFromGroup: mockUnassignFromGroup,
      logout: () => ({ loggedOut: token }),
    },
  }),
}));

import { request as httpRequest } from 'http';
import { AddressInfo } from 'net';
import knex from 'knex';
import { ServiceBroker } from 'moleculer';
import dbConfig from '../knexfile';
import ApiService from './api.service';
import AuthService from './auth.service';
import PublicService from './public.service';
import TenantsService from './tenants.service';
import TenantUsersService from './tenantUsers.service';
import UsersService from './users.service';

type Id = number | string;
const syncGroupId = 921001;
const tenantGroupId = 921002;
const invitedGroupId = 921003;
const foreignGroupId = 921004;
const mockAuthUsers: Record<string, { id: number; type: string }> = {
  member: { id: 922001, type: 'USER' },
  admin: { id: 922002, type: 'ADMIN' },
  tenantAdmin: { id: 922003, type: 'USER' },
  invitee: { id: 922004, type: 'USER' },
  suppliedInvitee: { id: 922005, type: 'ADMIN' },
  addedUser: { id: 922006, type: 'USER' },
};
const mockInvite = jest.fn(({ companyCode }) =>
  companyCode ? { id: invitedGroupId, companyCode } : mockAuthUsers.invitee,
);
const mockAssignToGroup = jest.fn();
const mockUnassignFromGroup = jest.fn();

const blockedActions = ['createMany', 'updateMany', 'removeMany', 'replace', 'removeAllEntities'];

function createProbeActions(actionNames: string[]) {
  return Object.fromEntries(
    actionNames.map((name) => [name, { rest: `POST /rest-${name}`, handler: () => name }]),
  );
}

describe('membership security through the API gateway', () => {
  const broker = new ServiceBroker({ logger: false });
  const db = knex(dbConfig);
  let baseUrl: string;
  let memberId: Id;
  let tenantId: Id;
  let membershipId: Id;

  function request(
    method: string,
    path: string,
    token?: string,
    body?: Record<string, unknown>,
    profile?: Id,
  ) {
    return new Promise<{ status: number; json: () => any }>((resolve, reject) => {
      const req = httpRequest(
        `${baseUrl}/rusys${path}`,
        {
          method,
          headers: {
            ...(token && { authorization: `Bearer ${token}` }),
            ...(profile && { 'x-profile': String(profile) }),
            ...(body && { 'content-type': 'application/json' }),
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(data) }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }

  beforeAll(async () => {
    for (const service of [
      AuthService,
      TenantsService,
      TenantUsersService,
      UsersService,
      PublicService,
    ]) {
      broker.createService(service);
    }
    broker.createService({
      name: 'requests',
      actions: { getExpertSpecies: () => [], isExpertUser: () => false },
    });
    broker.createService({
      name: 'forms',
      actions: { populateByProp: () => ({}), getTasksCount: () => 0 },
    });
    broker.createService({
      name: 'taxonomies.species',
      actions: { getPublicItems: () => [], getPublicItem: () => ({ id: 1 }) },
    });
    // These stand-ins give the denylisted actions a REST declaration to prove
    // the gateway denies them even if a future mixin adds one.
    broker.createService({ name: 'probe', actions: createProbeActions(blockedActions) });
    broker.createService({
      name: '$node.httpTest',
      settings: { rest: '/node-probe' },
      actions: createProbeActions(['nested.info']),
    });
    const api = broker.createService(ApiService);
    api.settings.port = 0;
    api.settings.ip = '127.0.0.1';
    await broker.start();
    api.regenerateAllAutoAliases();
    api.regenerateAllAutoAliases.flush();
    baseUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;

    const [member, tenantAdmin] = await db('users')
      .insert(
        [mockAuthUsers.member, mockAuthUsers.tenantAdmin].map(({ id, type }) => ({
          authUserId: id,
          type,
          firstName: 'Synthetic',
        })),
      )
      .returning('id');
    memberId = member.id;
    const [tenant] = await db('tenants')
      .insert({ name: 'Synthetic tenant', authGroupId: tenantGroupId })
      .returning('id');
    tenantId = tenant.id;
    const [membership] = await db('tenantUsers')
      .insert([
        { tenantId, userId: memberId, role: 'USER' },
        { tenantId, userId: tenantAdmin.id, role: 'ADMIN' },
      ])
      .returning('id');
    membershipId = membership.id;
  });

  afterAll(async () => {
    try {
      await broker.stop();
      const users = db('users')
        .select('id')
        .whereIn(
          'authUserId',
          Object.values(mockAuthUsers).map(({ id }) => id),
        );
      const tenants = db('tenants')
        .select('id')
        .whereIn('authGroupId', [syncGroupId, tenantGroupId, invitedGroupId, foreignGroupId]);
      await db('tenantUsers').whereIn('userId', users).orWhereIn('tenantId', tenants).delete();
      await db('tenants').whereIn('id', tenants).delete();
      await db('users').whereIn('id', users).delete();
    } finally {
      await db.destroy();
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    '/tenantUsers/createRelationshipsIfNeeded',
    '/tenantUsers.createRelationshipsIfNeeded',
    '/tenantUsers/create',
    '/tenantUsers/remove',
    '/tenantUsers/replace',
    '/tenantUsers/createMany',
    '/tenantUsers/addUser',
    '/tenantUsers/updateUser',
    '/tenantUsers/removeUser',
    '/tenantUsers/removeUsers',
    '/tenantUsers/removeTenants',
    '/tenants/findOrCreate',
    '/tenants/create',
    '/tenants/update',
    '/tenants/replace',
    '/users/findOrCreate',
    '/users/resolveByAuthUser',
    '/users/create',
    '/users/update',
    '/auth/createUserWithTenantsIfNeeded',
    '/auth/users/assignToGroup',
    '/auth/users/unassignFromGroup',
    '/auth/users/invite',
    '/auth/groups/update',
    '/auth/permissions/modifyAccessForGroup',
    '/auth/public/getUsersInGroup',
    '/~node/actions',
  ])('does not map POST %s by action name', async (path) => {
    const invalidFields = { authGroup: 'invalid', authUser: 'invalid', role: 'invalid' };
    expect((await request('POST', path, 'member', invalidFields)).status).toBe(404);
  });

  it.each([
    ...blockedActions.map((action) => `/probe/rest-${action}`),
    '/node-probe/rest-nested.info',
  ])('blocks a declared REST alias for %s', async (path) => {
    expect((await request('POST', path, 'admin')).status).toBe(404);
  });

  it.each([
    ['/auth/login', { token: 'member' }],
    ['/auth/evartai/login', { token: 'member' }],
    ['/auth/evartai/sign', { signed: true }],
    ['/auth/refresh', { token: 'refreshed' }],
    ['/auth/refreshToken', { token: 'refreshed' }],
  ])('serves POST %s without a session', async (path, expected) => {
    const response = await request('POST', path, undefined, { token: 'refresh' });
    expect(response.status).toBe(200);
    expect(response.json()).toEqual(expected);
  });

  it.each(['/auth/me', '/users/me'])('authenticates GET %s', async (path) => {
    expect((await request('GET', path)).status).toBe(401);
    const response = await request('GET', path, 'member');
    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({ id: memberId });
  });

  it.each(['/auth/users/logout', '/users/logout'])('authenticates POST %s', async (path) => {
    expect((await request('POST', path)).status).toBe(401);
    const response = await request('POST', path, 'member');
    expect(response.status).toBe(200);
    expect(response.json()).toEqual({ loggedOut: 'member' });
  });

  it.each(['/ping', '/public/ping', '/public/species', '/public/species/1'])(
    'preserves public GET %s',
    async (path) => {
      expect((await request('GET', path)).status).toBe(200);
    },
  );

  it('preserves profile and tenant membership reads', async () => {
    const profiles = await request('GET', '/profiles', 'member');
    expect(profiles.status).toBe(200);
    expect(profiles.json()).toContainEqual(expect.objectContaining({ id: tenantId, role: 'USER' }));

    const path = `/tenants/${tenantId}/users`;
    const members = await request('GET', path, 'tenantAdmin', undefined, tenantId);
    expect(members.status).toBe(200);
    expect(members.json().rows).toContainEqual(
      expect.objectContaining({ id: memberId, role: 'USER' }),
    );

    const member = await request('GET', `${path}/${memberId}`, 'tenantAdmin', undefined, tenantId);
    expect(member.status).toBe(200);
    expect(member.json()).toMatchObject({ id: memberId, role: 'USER' });
  });

  it('keeps tenant details editable while ignoring client group fields', async () => {
    const path = `/tenants/${tenantId}`;
    try {
      const response = await request(
        'PATCH',
        path,
        'tenantAdmin',
        {
          name: 'Renamed synthetic tenant',
          authGroup: foreignGroupId,
          authGroupId: foreignGroupId,
          auth_group: foreignGroupId,
          auth_group_id: foreignGroupId,
        },
        tenantId,
      );
      expect(response.status).toBe(200);
      const saved = await db('tenants').where({ id: tenantId }).first();
      expect(saved).toMatchObject({ name: 'Renamed synthetic tenant', authGroupId: tenantGroupId });
    } finally {
      await db('tenants').where({ id: tenantId }).update({ authGroupId: tenantGroupId });
    }
  });

  it('takes the group for an HTTP tenant invitation from auth', async () => {
    const response = await request('POST', '/tenants', 'admin', {
      companyName: 'Invited synthetic tenant',
      companyCode: 'test-company',
      companyPhone: '5550100',
      companyEmail: 'synthetic@example.test',
      authGroup: foreignGroupId,
      authGroupId: foreignGroupId,
      auth_group: foreignGroupId,
      auth_group_id: foreignGroupId,
      companyId: foreignGroupId,
    });
    expect(response.status).toBe(200);
    expect(mockInvite).toHaveBeenCalledWith({
      companyCode: 'test-company',
      notify: ['synthetic@example.test'],
    });
    const saved = await db('tenants').where({ code: 'test-company' }).first();
    expect(saved).toMatchObject({ authGroupId: invitedGroupId });
  });

  it('takes the user identity for an HTTP user invitation from auth', async () => {
    const response = await request('POST', '/users', 'admin', {
      personalCode: 'synthetic-code',
      firstName: 'Synthetic',
      lastName: 'Invitee',
      phone: '5550100',
      email: 'invitee@example.test',
      authUser: mockAuthUsers.suppliedInvitee,
      update: true,
    });
    expect(response.status).toBe(200);
    const { id } = response.json();
    const saved = await db('users').where({ id }).first();
    expect(saved).toMatchObject({ authUserId: mockAuthUsers.invitee.id, type: 'USER' });
  });

  it('denies role changes by a member through both PATCH aliases and generic CRUD', async () => {
    const role = 'ADMIN';
    expect(
      (
        await request(
          'PATCH',
          `/tenants/${tenantId}/users/${memberId}`,
          'member',
          { role },
          tenantId,
        )
      ).status,
    ).toBe(401);
    expect(
      (await request('PATCH', `/users/${memberId}`, 'member', { role, tenantId })).status,
    ).toBe(401);
    expect(
      (await request('PATCH', `/users/${memberId}`, 'member', { role }, tenantId)).status,
    ).toBe(401);
    try {
      expect(
        (await request('POST', '/tenantUsers/update', 'member', { id: membershipId, role })).status,
      ).toBe(404);
      expect(mockAssignToGroup).not.toHaveBeenCalled();
      const saved = await db('tenantUsers').where({ id: membershipId }).first();
      expect(saved.role).toBe('USER');
    } finally {
      await db('tenantUsers').where({ id: membershipId }).update({ role: 'USER' });
    }
  });

  it('preserves member contact edits and tenant administrator role changes', async () => {
    const response = await request('PATCH', `/users/${memberId}`, 'member', { phone: '5550101' });
    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({ phone: '5550101' });

    const path = `/tenants/${tenantId}/users/${memberId}`;
    expect(
      (
        await request(
          'PATCH',
          path,
          'tenantAdmin',
          { role: 'ADMIN', groupId: foreignGroupId },
          tenantId,
        )
      ).status,
    ).toBe(200);
    expect(mockAssignToGroup).toHaveBeenCalledWith(mockAuthUsers.member.id, tenantGroupId, 'ADMIN');
    const saved = await db('tenantUsers').where({ id: membershipId }).first();
    expect(saved.role).toBe('ADMIN');
  });

  it('preserves system administrator membership creation and removal', async () => {
    const [user] = await db('users')
      .insert({ authUserId: mockAuthUsers.addedUser.id })
      .returning('id');
    const path = `/tenants/${tenantId}/users/${user.id}`;
    const query = { tenant: tenantId, user: user.id };

    expect((await request('POST', path, 'admin', { groupId: foreignGroupId })).status).toBe(200);
    expect(mockAssignToGroup).toHaveBeenCalledWith(
      mockAuthUsers.addedUser.id,
      tenantGroupId,
      'USER',
    );
    await expect(broker.call('tenantUsers.findOne', { query })).resolves.toMatchObject({
      role: 'USER',
    });

    expect((await request('DELETE', `${path}?groupId=${foreignGroupId}`, 'admin')).status).toBe(
      200,
    );
    expect(mockUnassignFromGroup).toHaveBeenCalledWith(mockAuthUsers.addedUser.id, tenantGroupId);
    await expect(broker.call('tenantUsers.findOne', { query })).resolves.toBeUndefined();
  });

  it('keeps trusted login sync able to create a tenant and synchronize its membership', async () => {
    await db('tenantUsers')
      .whereIn('tenantId', db('tenants').select('id').where({ authGroupId: syncGroupId }))
      .delete();
    await db('tenants').where({ authGroupId: syncGroupId }).delete();
    expect((await request('POST', '/auth/login')).status).toBe(200);
    const tenant = await db('tenants').where({ authGroupId: syncGroupId }).first();
    expect(tenant).toMatchObject({ name: 'Login sync' });
    const membership = await db('tenantUsers')
      .where({ tenantId: tenant.id, userId: memberId })
      .first();
    expect(membership.role).toBe('ADMIN');

    await broker.call('auth.createUserWithTenantsIfNeeded', {
      authUser: mockAuthUsers.member,
      authUserGroups: [{ id: syncGroupId, role: 'USER' }],
    });
    const synced = await db('tenantUsers').where({ id: membership.id }).first();
    expect(synced.role).toBe('USER');
    expect(mockAssignToGroup).not.toHaveBeenCalled();
  });
});
