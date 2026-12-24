// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { graph, namedNode } from 'rdflib'
import type { DataBrowserContext, PaneDefinition } from 'pane-registry'
import FolderPaneView from '../src/components/folder-pane-view/FolderPaneView'

describe('folder pane creation navigation', () => {
  it('opens a direct file as a resource and uses its parent for creation', async () => {
    const view = new FolderPaneView()
    const file = namedNode('https://pod.example/notes/readme.txt')
    view.subject = file
    view.browserContext = {
      session: { store: graph(), logic: { resource: { isContainer: () => false } } }
    } as unknown as DataBrowserContext
    view['loadResource'] = vi.fn(async () => {})
    const show = vi.fn<typeof view['showSubject']>()
    view['showSubject'] = show
    await view['showInitialContainer'](file)
    expect(show).toHaveBeenCalledWith(file)
    expect(view.getActiveContainer()?.uri).toBe('https://pod.example/notes/')
  })

  it('does not restore an old snapshot after newer document statements arrive', async () => {
    const view = new FolderPaneView()
    const resource = namedNode('https://pod.example/notes.ttl')
    const store = graph()
    const predicate = namedNode('https://example.test/status')
    const oldValue = namedNode('https://example.test/old')
    const newValue = namedNode('https://example.test/new')
    store.add(resource, predicate, oldValue, resource.doc())
    let rejectLoad: ((error: Error) => void) | undefined
    const load = vi.fn(() => new Promise<never>((_, reject) => {
      rejectLoad = reject
    }))
    Object.defineProperty(store, 'fetcher', { value: { load } })
    view.browserContext = {
      session: { store, logic: {} }
    } as unknown as DataBrowserContext

    const loading = view['loadResource'](resource)
    store.removeMatches(resource, predicate, undefined, resource.doc())
    store.add(resource, predicate, newValue, resource.doc())
    rejectLoad?.(new Error('temporary refresh failure'))

    await expect(loading).rejects.toThrow('temporary refresh failure')
    const statements = store.statementsMatching(undefined, undefined, undefined, resource.doc())
    expect(statements).toHaveLength(1)
    expect(statements[0].object.sameTerm(newValue)).toBe(true)
  })

  it('passes an indexed Pad subject unchanged to the created pane', () => {
    const view = new FolderPaneView()
    const createdSubject = namedNode('https://pod.example/pad/index.ttl#this')
    const render = vi.fn().mockReturnValue(document.createElement('div'))
    const pane = {
      name: 'pad',
      render
    } as unknown as PaneDefinition
    const context = {
      session: {
        paneRegistry: {
          byName: vi.fn().mockReturnValue(pane)
        }
      }
    } as unknown as DataBrowserContext

    view.browserContext = context
    vi.spyOn(
      view as unknown as {
        showResourceInContentView: (
          subject: ReturnType<typeof namedNode>,
          pane?: PaneDefinition
        ) => Promise<void>
      },
      'showResourceInContentView'
    ).mockImplementation(async (subject, selectedPane) => {
      selectedPane?.render(subject, context)
    })

    view.openCreatedResource(createdSubject, pane)

    expect(render).toHaveBeenCalledWith(createdSubject, context)
    expect(render.mock.calls[0][0].uri).toBe(createdSubject.uri)
  })

  it('does not remap an indexed created resource when preserving its subject', () => {
    const view = new FolderPaneView()
    const createdSubject = namedNode('https://pod.example/pad/index.ttl#this')
    const pane = { name: 'pad' } as unknown as PaneDefinition
    const showResource = vi.spyOn(
      view as unknown as {
        showResourceInContentView: (
          subject: ReturnType<typeof namedNode>,
          selectedPane?: PaneDefinition,
          indexRequested?: boolean
        ) => Promise<void>
      },
      'showResourceInContentView'
    ).mockResolvedValue(undefined)

    view['showSubject'](createdSubject, pane, true)

    expect(showResource).toHaveBeenCalledWith(createdSubject, pane, false, false, false)
  })

  it('resolves a selected schedule container after loading its members', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/schedule/')
    const details = namedNode(`${container.uri}details.ttl`)
    const eventSubject = namedNode(`${details.uri}#event`)
    const store = graph()
    let loaded = false
    const resourceLogic = {
      isContainer: (resource: typeof container) => resource.uri.endsWith('/'),
      containerHasIndexDocument: () => false,
      getContainerMembers: () => loaded ? [details] : []
    }
    view.browserContext = {
      session: { store, logic: { resource: resourceLogic } }
    } as unknown as DataBrowserContext
    view.subject = namedNode('https://pod.example/')
    const target = document.createElement('div')
    Object.defineProperty(view, 'resourceTarget', { get: () => target })
    view['loadResource'] = vi.fn(async resource => {
      if (resource.sameTerm(container)) loaded = true
      if (resource.sameTerm(details)) {
        store.add(eventSubject, namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), namedNode('http://www.w3.org/ns/pim/schedule#SchedulableEvent'), details)
      }
    })
    const render = vi.fn<typeof view['renderExplorerInto']>(async () => {})
    view['renderExplorerInto'] = render

    view['handleResourceSelected'](new CustomEvent('resource-selected', { detail: { resource: container } }))

    await vi.waitFor(() => expect(render).toHaveBeenCalled())
    expect(render.mock.calls[0][1].sameTerm(eventSubject)).toBe(true)
    expect(render.mock.calls[0][2]).toBeUndefined()
  })

  it.each(['index.ttl#this', 'details.ttl#event'])(
    'hides the explorer header for the application subject %s',
    async applicationPath => {
      const view = new FolderPaneView()
      const applicationSubject = namedNode(`https://pod.example/app/${applicationPath}`)
      const render = vi.fn<typeof view['renderExplorerInto']>(async () => {})
      Object.defineProperty(view, 'resourceTarget', { get: () => document.createElement('div') })
      view.browserContext = {
        session: {
          store: graph(),
          logic: { resource: { isContainer: () => false } }
        }
      } as unknown as DataBrowserContext
      view['loadResource'] = vi.fn(async () => {})
      view['renderExplorerInto'] = render

      view['showSubject'](applicationSubject)

      await vi.waitFor(() => expect(render).toHaveBeenCalled())
      expect(render.mock.calls[0][3]).toEqual(expect.objectContaining({ showHeader: false }))
    }
  )

  it('checks a standalone container for an application after loading it', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/schedule/')
    const details = namedNode(`${container.uri}details.ttl`)
    const store = graph()
    view.subject = container
    view.browserContext = {
      session: {
        store,
        logic: { resource: { containerHasIndexDocument: () => false, getContainerMembers: () => [details] } }
      }
    } as unknown as DataBrowserContext
    view['loadResource'] = vi.fn(async () => {})
    const show = vi.fn<typeof view['showSubject']>()
    view['showSubject'] = show

    await view['showInitialContainer'](container)

    expect(show).toHaveBeenCalledWith(container)
  })

  it('marks an initial folder load busy until its request completes', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/notes/')
    let resolveLoad!: () => void
    view.subject = container
    view.browserContext = {
      session: {
        store: graph(),
        logic: { resource: {
          isContainer: () => true,
          containerHasIndexDocument: () => false,
          getContainerMembers: () => []
        } }
      }
    } as unknown as DataBrowserContext
    view['loadResource'] = vi.fn(() => new Promise<void>(resolve => {
      resolveLoad = resolve
    }))
    view['renderContainerView'] = vi.fn()

    const loading = view['showInitialContainer'](container)
    expect(view['contentBusy']).toBe(true)
    expect(view['contentAnnouncement']).toBe('')

    resolveLoad()
    await loading

    expect(view['contentBusy']).toBe(false)
    expect(view['contentAnnouncement']).toBe('Content loaded.')
  })

  it('does not let an older initial load clear a newer selection busy state', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/notes/')
    const selected = namedNode('https://pod.example/notes/today/')
    let resolveLoad!: () => void
    view.subject = container
    view.browserContext = {
      session: {
        store: graph(),
        logic: { resource: {
          isContainer: () => true,
          containerHasIndexDocument: () => false,
          getContainerMembers: () => []
        } }
      }
    } as unknown as DataBrowserContext
    view['loadResource'] = vi.fn(() => new Promise<void>(resolve => {
      resolveLoad = resolve
    }))
    view['renderContainerView'] = vi.fn()

    const loading = view['showInitialContainer'](container)
    view.selectedResource = selected
    view['renderGeneration']++

    resolveLoad()
    await loading

    expect(view['contentBusy']).toBe(true)
  })

  it('still opens a selected ordinary folder as a listing', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/notes/')
    view.subject = namedNode('https://pod.example/')
    view.browserContext = {
      session: {
        store: graph(),
        logic: { resource: {
          isContainer: () => true,
          containerHasIndexDocument: () => false,
          getContainerMembers: () => []
        } }
      }
    } as unknown as DataBrowserContext
    Object.defineProperty(view, 'resourceTarget', { get: () => document.createElement('div') })
    view['loadResource'] = vi.fn(async () => {})
    const render = vi.fn<typeof view['renderContainerView']>()
    view['renderContainerView'] = render

    view['handleResourceSelected'](new CustomEvent('resource-selected', { detail: { resource: container } }))

    await vi.waitFor(() => expect(render).toHaveBeenCalledWith(container))
  })

  it('reports an unreadable details document instead of displaying an empty folder', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/schedule/')
    const details = namedNode(`${container.uri}details.ttl`)
    view.subject = namedNode('https://pod.example/')
    view.browserContext = {
      session: { store: graph(), logic: { resource: {
        isContainer: () => true,
        containerHasIndexDocument: () => false,
        getContainerMembers: () => [details]
      } } }
    } as unknown as DataBrowserContext
    Object.defineProperty(view, 'resourceTarget', { get: () => document.createElement('div') })
    view['loadResource'] = vi.fn(async resource => {
      if (resource.sameTerm(details)) throw new Error('details unavailable')
    })
    const showError = vi.fn<typeof view['showContentError']>()
    const renderFolder = vi.fn<typeof view['renderContainerView']>()
    view['showContentError'] = showError
    view['renderContainerView'] = renderFolder

    view['handleResourceSelected'](new CustomEvent('resource-selected', { detail: { resource: container } }))

    await vi.waitFor(() => expect(showError).toHaveBeenCalledWith({
      title: 'Unable to load this folder',
      message: 'The details document could not be loaded. Try again.'
    }))
    expect(renderFolder).not.toHaveBeenCalled()
  })

  it.each(['index', 'plain-details', 'untyped-event', 'explicit-folder'])('preserves %s routing when details.ttl exists', async mode => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/app/')
    const details = namedNode(`${container.uri}details.ttl`)
    const index = namedNode(`${container.uri}index.ttl#this`)
    const store = graph()
    store.add(namedNode(`${details.uri}#event`), namedNode('https://example.test/p'), namedNode('https://example.test/o'), details)
    if (mode === 'plain-details') store.removeMany(namedNode(`${details.uri}#event`), undefined, undefined, details)
    view.subject = namedNode('https://pod.example/')
    view.browserContext = {
      session: { store, logic: { resource: {
        isContainer: () => true,
        containerHasIndexDocument: () => mode === 'index',
        getContainerMembers: () => [details]
      } } }
    } as unknown as DataBrowserContext
    Object.defineProperty(view, 'resourceTarget', { get: () => document.createElement('div') })
    const load = vi.fn(async (resource: typeof container) => {
      if (mode === 'index' && resource.sameTerm(index.doc())) throw new Error('index unavailable')
    })
    view['loadResource'] = load
    const renderExplorer = vi.fn<typeof view['renderExplorerInto']>(async () => {})
    const renderFolder = vi.fn<typeof view['renderContainerView']>()
    view['renderExplorerInto'] = renderExplorer
    view['renderContainerView'] = renderFolder

    view['showSubject'](container, mode === 'explicit-folder' ? { name: 'folder' } as PaneDefinition : undefined)

    if (mode === 'index') {
      await vi.waitFor(() => expect(renderExplorer).toHaveBeenCalled())
      expect(renderExplorer.mock.calls[0][1].sameTerm(index)).toBe(true)
      expect(load).not.toHaveBeenCalledWith(details, false)
    } else {
      await vi.waitFor(() => expect(renderFolder).toHaveBeenCalledWith(container))
      if (mode === 'explicit-folder') expect(load).not.toHaveBeenCalledWith(details, false)
    }
  })

  it('keeps an explicitly requested index even when its listing omits it', async () => {
    const view = new FolderPaneView()
    const container = namedNode('https://pod.example/app/')
    const index = namedNode(`${container.uri}index.ttl#this`)
    view.subject = namedNode('https://pod.example/')
    view.browserContext = {
      session: { store: graph(), logic: { resource: {
        isContainer: () => true,
        containerHasIndexDocument: () => false,
        getContainerMembers: () => [namedNode(`${container.uri}details.ttl`)]
      } } }
    } as unknown as DataBrowserContext
    Object.defineProperty(view, 'resourceTarget', { get: () => document.createElement('div') })
    view['loadResource'] = vi.fn(async () => {})
    const render = vi.fn<typeof view['renderExplorerInto']>(async () => {})
    view['renderExplorerInto'] = render

    view['showSubject'](index)

    await vi.waitFor(() => expect(render).toHaveBeenCalled())
    expect(render.mock.calls[0][1].sameTerm(index)).toBe(true)
  })

  it('refreshes the active container when a nested selected file changes', () => {
    const view = new FolderPaneView()
    const store = graph()
    const root = namedNode('https://pod.example/')
    const container = namedNode(`${root.uri}nested/`)
    const file = namedNode(`${container.uri}note.txt`)
    const refreshResources = vi.fn()
    const refresh = vi.fn()
    const target = document.createElement('div')
    const containerView = document.createElement('folder-pane-container') as HTMLElement & {
      refresh: (reloadFromServer?: boolean) => Promise<void>
    }
    containerView.refresh = refresh
    target.appendChild(containerView)
    view.subject = root
    view.selectedResource = file
    view.browserContext = {
      session: {
        store,
        logic: { resource: { isContainer: () => false } }
      }
    } as unknown as DataBrowserContext
    Object.defineProperty(view, 'isConnected', { value: true })
    Object.defineProperty(view, 'resourceTarget', { get: () => target })
    Object.defineProperty(view, 'sidebar', { get: () => ({ refreshResources }) })

    view['handleDownstreamChange']({ store, subject: container })

    expect(refreshResources).toHaveBeenCalledWith(container)
    expect(refresh).toHaveBeenCalledWith(false)
  })

  it('shares updater callbacks and stops notifying disconnected views', () => {
    const store = graph()
    const container = namedNode('https://pod.example/nested/')
    const listeners: Array<() => void> = []
    const addDownstreamChangeListener = vi.fn((_container, listener: () => void) => {
      listeners.push(listener)
    })
    Object.defineProperty(store, 'updater', {
      value: { addDownstreamChangeListener },
      configurable: true
    })
    const firstView = new FolderPaneView()
    const secondView = new FolderPaneView()
    const firstRefresh = vi.fn()
    const secondRefresh = vi.fn()
    const context = {
      session: {
        store,
        logic: { resource: { isContainer: () => false, fetchMetadata: vi.fn().mockResolvedValue({ access: { canEdit: false } }) } }
      }
    } as unknown as DataBrowserContext

    for (const [view, refreshResources] of [[firstView, firstRefresh], [secondView, secondRefresh]] as const) {
      view.subject = namedNode('https://pod.example/')
      view.selectedResource = namedNode(`${container.uri}note.txt`)
      view.browserContext = context
      Object.defineProperty(view, 'isConnected', { value: true })
      Object.defineProperty(view, 'sidebar', { get: () => ({ refreshResources }) })
      view['updated'](new Map([['selectedResource', undefined]]) as never)
    }

    expect(addDownstreamChangeListener).toHaveBeenCalledTimes(1)
    expect(listeners).toHaveLength(1)

    listeners[0]()
    expect(firstRefresh).toHaveBeenCalledTimes(1)
    expect(secondRefresh).toHaveBeenCalledTimes(1)

    firstView['disconnectedCallback']()
    firstRefresh.mockClear()
    secondRefresh.mockClear()
    listeners[0]()

    expect(firstRefresh).not.toHaveBeenCalled()
    expect(secondRefresh).toHaveBeenCalledTimes(1)
  })
})
