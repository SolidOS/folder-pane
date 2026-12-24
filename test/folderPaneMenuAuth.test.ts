// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { sym } from 'rdflib'
import * as paneRegistry from 'pane-registry'
import type { DataBrowserContext } from 'pane-registry'
import { authSession, solidLogicSingleton } from 'solid-logic'
import FolderPaneContainer from '../src/components/folder-pane-container/FolderPaneContainer'
import FolderPaneStorageHeader from '../src/components/folder-pane-storage-header/FolderPaneStorageHeader'
import * as resourceActionItems from '../src/resourceActionItems'
import { createRequestQueue } from '../src/requestQueue'
import { resourceAccessCache } from '../src/accessCache'
import * as debug from '../src/debug'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
  resourceAccessCache.clear()
})

describe('folder menu access after identity changes', () => {
  function createContext () {
    const root = sym('https://example.test/menu-auth/')
    const file = sym('https://example.test/menu-auth/file.ttl')
    let canDelete = true
    const fetchMetadataWithDelete = vi.fn(async () => ({
      access: { canEdit: canDelete, canManageAccess: false, isPublic: false, isPublicKnown: true, canDelete }
    }))
    const resourceLogic = {
      ...solidLogicSingleton.resource,
      getContainerMembers: () => [file],
      isHiddenFile: () => false,
      isContainer: () => false,
      fetchMetadataWithDelete
    }
    const Events = authSession.events.constructor as new () => typeof authSession.events
    const events = new Events()
    const session = new Proxy(authSession, {
      get: (target, key) => key === 'events' ? events : Reflect.get(target, key, target)
    })
    const sessionAuthn = new Proxy(solidLogicSingleton.authn, {
      get: (target, key) => key === 'authSession' ? session : Reflect.get(target, key, target)
    })
    const logic = { ...solidLogicSingleton, authn: sessionAuthn, resource: resourceLogic }
    const context: DataBrowserContext = {
      dom: document,
      getOutliner: () => undefined,
      session: { paneRegistry, store: solidLogicSingleton.store, logic }
    }
    return { root, file, context, events, resourceLogic, setCanDelete: (value: boolean) => { canDelete = value } }
  }

  it('refreshes the storage header menu when the identity changes or is restored', async () => {
    vi.spyOn(resourceActionItems, 'loadResourcePaneMenuItems').mockResolvedValue([])
    const { file, context, events, setCanDelete } = createContext()
    const header = new FolderPaneStorageHeader()
    header.subject = file
    header.browserContext = context
    document.body.append(header)

    await vi.waitFor(() => expect(header.canDelete).toBe(true))
    setCanDelete(false)
    authSession.events.emit('sessionChange')
    await header.updateComplete
    expect(header.canDelete).toBe(true)
    events.emit('sessionChange')
    await vi.waitFor(() => expect(header.canDelete).toBe(false))
    setCanDelete(true)
    events.emit('sessionRestore')
    await vi.waitFor(() => expect(header.canDelete).toBe(true))

    header.remove()
    setCanDelete(false)
    events.emit('sessionChange')
    expect(header.canDelete).toBe(true)
    document.body.append(header)
    await vi.waitFor(() => expect(header.canDelete).toBe(false))
  })

  it('refreshes folder item menu access when the identity changes or is restored', async () => {
    const { root, file, context, events, resourceLogic, setCanDelete } = createContext()
    const container = new FolderPaneContainer()
    container.subject = root
    container.resourceLogic = resourceLogic
    container.browserContext = context
    document.body.append(container)

    const menu = () => container.renderRoot.querySelector('solid-ui-resource-actions-menu')
    await vi.waitFor(() => expect(menu()?.subjectUri).toBe(file.uri))
    await vi.waitFor(() => expect(menu()?.handleDeleteClick).toBeTypeOf('function'))
    setCanDelete(false)
    events.emit('sessionChange')
    await vi.waitFor(() => expect(menu()?.handleDeleteClick).toBeUndefined())
    setCanDelete(true)
    events.emit('sessionRestore')
    await vi.waitFor(() => expect(menu()?.handleDeleteClick).toBeTypeOf('function'))
  })

  function createContainerDetails () {
    const { root, context, resourceLogic } = createContext()
    const container = new FolderPaneContainer()
    container.browserContext = context
    vi.spyOn(context.session.store.fetcher, 'load').mockResolvedValue(undefined)
    vi.spyOn(context.session.store.fetcher, 'getHeader').mockReturnValue(['user="read control", public="read"'])
    const resource = { id: root.uri, subject: root, parentId: null, isContainer: true }
    return { container, resource, resourceLogic }
  }

  it('retains stored WAC permissions with Delete disabled when container metadata fails', async () => {
    const { container, resource, resourceLogic } = createContainerDetails()
    const failure = new Error('Metadata unavailable')
    resourceLogic.fetchMetadataWithDelete.mockRejectedValue(failure)
    const warn = vi.spyOn(debug, 'warn').mockImplementation(() => {})

    await expect(container['loadContainerDetails'](resource)).resolves.toBeUndefined()

    const access = { state: 'public', canManageAccess: true, canDelete: false }
    expect(container['resourceAccess'].get(resource.id)).toEqual(access)
    expect(resourceAccessCache.get(container['viewer'], resource.id)).toEqual(access)
    expect(warn).toHaveBeenCalledWith('Unable to load folder-pane container deletion metadata', failure)
  })

  it('retains stored WAC permissions when resource action metadata fails', async () => {
    const { root, context, resourceLogic } = createContext()
    const container = new FolderPaneContainer()
    container.browserContext = context
    vi.spyOn(context.session.store.fetcher, 'getHeader').mockReturnValue(['user="read control", public="read"'])
    resourceLogic.fetchMetadataWithDelete.mockRejectedValue(new Error('Metadata unavailable'))
    vi.spyOn(resourceActionItems, 'loadResourcePaneMenuItems').mockResolvedValue([])
    const resource = { id: root.uri, subject: root, parentId: null, isContainer: true }

    await expect(container['loadResourceActionMenuItems'](resource)).resolves.toBeUndefined()

    expect(container['resourceAccess'].get(resource.id)).toEqual({
      state: 'public', canManageAccess: true, canDelete: false
    })
  })

  it('queues container metadata behind other details and retries rate-limited lookups', async () => {
    const { container, resource, resourceLogic } = createContainerDetails()
    container['detailsQueue'] = createRequestQueue({ concurrency: 1, wait: async () => {} })
    container['memberLoad'].set(resource.id, 'loaded')
    let release!: () => void
    const blocker = container['detailsQueue'].run(() => new Promise<void>(resolve => { release = resolve }))
    resourceLogic.fetchMetadataWithDelete.mockRejectedValueOnce(new Error('Status: 429'))

    const loading = container['loadContainerDetails'](resource)
    await Promise.resolve()
    expect(resourceLogic.fetchMetadataWithDelete).not.toHaveBeenCalled()
    release()
    await blocker
    await loading

    expect(resourceLogic.fetchMetadataWithDelete).toHaveBeenCalledTimes(2)
    expect(container['resourceAccess'].get(resource.id)).toEqual({
      state: 'public', canManageAccess: true, canDelete: true
    })
  })

  it.each([false, true])('ignores stale container metadata after an identity change (failure: %s)', async failure => {
    const { container, resource, resourceLogic } = createContainerDetails()
    container['memberLoad'].set(resource.id, 'loaded')
    let finish!: () => void
    resourceLogic.fetchMetadataWithDelete.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => failure ? reject(new Error('Metadata unavailable')) : resolve({
        access: { canEdit: true, canManageAccess: false, isPublic: false, isPublicKnown: true, canDelete: true }
      })
    }))
    const loading = container['loadContainerDetails'](resource)
    await vi.waitFor(() => expect(resourceLogic.fetchMetadataWithDelete).toHaveBeenCalledOnce())
    container['handleAuthChange']()
    finish()
    await expect(loading).resolves.toBeUndefined()

    expect(container['resourceAccess'].has(resource.id)).toBe(false)
    expect(resourceAccessCache.get(container['viewer'], resource.id)).toBeUndefined()
  })
})
