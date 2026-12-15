/*   Folder pane
 **
 **  This outline pane lists the members of a folder
 */

import './components/folder-pane-view'
import './components/folder-pane-provider'
import type FolderPaneView from './components/folder-pane-view/FolderPaneView'
import type { DataBrowserContext, LayoutMode } from 'pane-registry'
import { icons } from 'solid-ui'
import { isJavaScriptFile, isJsonFile, isTurtleFile } from './helpers'
import './styles/folderPane.css'
import './styles/utilities.css'

export { getCreationNoun, getCreationPanes, getPaneLabel } from './helpers'

/**
 * How a folder is presented:
 * - `explorer`: storage header, sidebar and content (the viewer's own storage, the server root)
 * - `storage`: storage header, sidebar and content under the navbar of someone else's pod
 * - `container`: storage header and container contents, without a sidebar (a container URL opened on its own)
 */
export type FolderView = 'explorer' | 'storage' | 'container'

type FolderPaneRenderOptions = {
  folderView?: FolderView
  fullView?: boolean
  solo?: boolean
}

const FOLDER_VIEWS: FolderView[] = ['explorer', 'storage', 'container']
const MOBILE_LAYOUT_MAX_WIDTH = 768
const LAYOUT_CHANGE_EVENT = 'mashlib:layoutchange'

// Prefer the host's pane-registry layout; standalone hosts fall back to the viewport breakpoint.
export function resolveLayout (context: Pick<DataBrowserContext, 'environment'>): LayoutMode {
  const layout = context.environment?.layout
  if (layout === 'mobile' || layout === 'desktop') return layout
  if (typeof window === 'undefined') return 'desktop'
  return window.innerWidth <= MOBILE_LAYOUT_MAX_WIDTH ? 'mobile' : 'desktop'
}

export function folderViewFor (options: FolderPaneRenderOptions): FolderView {
  if (options.folderView && FOLDER_VIEWS.includes(options.folderView)) return options.folderView
  return options.fullView === true || options.solo === true ? 'container' : 'explorer'
}

export default {
  icon: icons.iconBase + 'noun_973694_expanded.svg',
  name: 'folder',

  // Create a new folder in a Solid system,
  mintNew: function (context, newPaneOptions) {
    const kb = context.session.store
    const newInstance =
      newPaneOptions.newInstance || kb.sym(newPaneOptions.newBase)
    let u = newInstance.uri
    if (u.endsWith('/')) {
      u = u.slice(0, -1) // chop off trailer
    } // { throw new Error('URI of new folder must end in "/" :' + u) }
    const normalizedInstance = kb.sym(u + '/')
    newPaneOptions.newInstance = normalizedInstance

    return kb.fetcher
      .webOperation('PUT', normalizedInstance.uri)
      .then(function () {
        return newPaneOptions
      })
  },

  label: function (subject, context) {
    if (isJavaScriptFile(subject) || isTurtleFile(subject) || isJsonFile(subject)) return null
    const resourceLogic = context.session.logic.resource
    if (!resourceLogic.isContainer(subject)) return null
    const n = resourceLogic.getContainerMemberCount(subject)
    if (n > 0) {
      return 'Contents (' + n + ')' // Show how many in hover text
    }
    return 'Contents (0)'
  },

  // Render a file folder in a LDP/solid system
  render: function (subject, context, paneOptions?: unknown) {

    const dom = context.dom
    const div = dom.createElement('div')
    div.classList.add('instancePane', 'folder-pane')
    const folderPaneView = div.appendChild(dom.createElement('folder-pane-view')) as FolderPaneView
    const renderOptions = paneOptions && typeof paneOptions === 'object'
      ? paneOptions as FolderPaneRenderOptions
      : {}
    folderPaneView.browserContext = context
    folderPaneView.subject = subject
    const folderView = folderViewFor(renderOptions)
    div.classList.add(`folder-pane--${folderView}`)
    folderPaneView.fullView = folderView === 'container'

    // The host updates context.environment without re-rendering folder explorers,
    // so re-read it on resize and when the host announces a layout change.
    const applyLayout = () => {
      const layout = resolveLayout(context)
      if (div.dataset.layout !== layout) div.dataset.layout = layout
      folderPaneView.layout = layout
    }
    applyLayout()
    const view = dom.defaultView
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => syncLayout()) : undefined
    let mounted = false
    const syncLayout = () => {
      if (div.isConnected) {
        mounted = true
        applyLayout()
      } else if (mounted) {
        resizeObserver?.disconnect()
        view?.removeEventListener('resize', syncLayout)
        view?.removeEventListener(LAYOUT_CHANGE_EVENT, syncLayout)
      }
    }
    resizeObserver?.observe(div)
    view?.addEventListener('resize', syncLayout)
    view?.addEventListener(LAYOUT_CHANGE_EVENT, syncLayout)

    return div
  }
}
// ends
