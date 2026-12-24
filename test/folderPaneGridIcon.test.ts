// @vitest-environment jsdom

import type { DataBrowserContext } from 'pane-registry'
import { fetcher, graph, sym } from 'rdflib'
import { afterEach, expect, it, vi } from 'vitest'
import type FolderPaneContainer from '../src/components/folder-pane-container/FolderPaneContainer'
import '../src/components/folder-pane-container/FolderPaneContainer'

const home = sym('https://pod.example/files/')
const folder = sym(`${home.uri}folder/`)
const file = sym(`${home.uri}homepage.html`)
const image = sym(`${home.uri}photo.png`)
const icon = 'https://pod.example/webpage.svg'
const imageIcon = 'https://pod.example/file-image.svg'

function mount (resolveIcon: () => Promise<string | undefined>) {
  const store = graph()
  fetcher(store)
  const load = vi.fn().mockResolvedValue(undefined)
  store.fetcher.load = load
  store.fetcher.getHeader = vi.fn().mockReturnValue([])
  const context = {
    session: {
      logic: { resource: { fetchMetadataWithDelete: async () => ({ access: {} }) } },
      store,
      paneRegistry: {
        list: [
          { name: 'internal', label: () => null, icon: '/internal.svg' },
          { name: 'image', label: subject => subject.uri.endsWith('.png') ? 'Image' : null, icon: imageIcon },
          { name: 'humanReadable', label: () => 'Webpage', icon: resolveIcon }
        ]
      }
    }
  } as unknown as DataBrowserContext
  const container = document.createElement('folder-pane-container') as FolderPaneContainer
  container.subject = home
  container.browserContext = context
  container.view = 'list'
  container.resourceLogic = {
    getContainerMembers: member => member.sameTerm(home) ? [folder, file, image] : [],
    isHiddenFile: () => false,
    isContainer: member => member.sameTerm(folder),
    containerHasIndexDocument: () => false,
    getContainerIndexThing: vi.fn(),
    uploadFiles: vi.fn()
  }
  document.body.append(container)
  return { container, load }
}

afterEach(() => document.body.replaceChildren())

it('shows the preferred pane icon in the grid only, without changing folder icons', async () => {
  const resolveIcon = vi.fn().mockResolvedValue(icon)
  const { container, load } = mount(resolveIcon)
  await container.updateComplete
  const root = container.shadowRoot!
  await vi.waitFor(() => expect(root.querySelector('.resource-list-icon icon-lucide-file')).not.toBeNull())
  expect(load).not.toHaveBeenCalledWith(file)
  expect(resolveIcon).not.toHaveBeenCalled()

  container.view = 'grid'
  await vi.waitFor(() => expect(root.querySelector('.resource-grid-pane-icon')?.getAttribute('src')).toBe(icon))
  expect(root.querySelector('.resource-grid-icon--container icon-lucide-folder')).not.toBeNull()
  expect(root.querySelector(`[data-resource-id="${image.uri}"] .resource-grid-pane-icon`)?.getAttribute('src')).toBe(imageIcon)
  expect(load).not.toHaveBeenCalledWith(file)
  expect(resolveIcon).toHaveBeenCalledTimes(1)

  root.querySelector('.resource-grid-pane-icon')!.dispatchEvent(new Event('error'))
  await container.updateComplete
  expect(root.querySelector('.resource-grid-icon icon-lucide-file')).not.toBeNull()
})
