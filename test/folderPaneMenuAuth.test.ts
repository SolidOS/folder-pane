// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { sym } from 'rdflib'
import * as paneRegistry from 'pane-registry'
import type { DataBrowserContext } from 'pane-registry'
import { authSession, solidLogicSingleton } from 'solid-logic'
import FolderPaneContainer from '../src/components/folder-pane-container/FolderPaneContainer'
import FolderPaneStorageHeader from '../src/components/folder-pane-storage-header/FolderPaneStorageHeader'
import * as resourceActionItems from '../src/resourceActionItems'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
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
})
