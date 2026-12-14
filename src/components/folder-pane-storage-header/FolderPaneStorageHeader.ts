import { html, nothing } from 'lit'
import { property, state } from 'lit/decorators.js'
import type { PropertyValues } from 'lit'
import type { DataBrowserContext, LayoutMode, PaneDefinition } from 'pane-registry'
import type { SolidLogic } from 'solid-logic'
import { customElement, login, showDialog, WebComponent } from 'solid-ui'
import AccessControlModal from 'solid-ui/components/access-control-modal'
import { requestResourceDeletion } from 'solid-ui/components/resource-actions-menu'
import type { PaneMenuItem } from 'solid-ui'
import type { NamedNode } from 'rdflib'
import 'solid-ui/components/button'
import 'solid-ui/components/menu'
import 'solid-ui/components/menu-item'
import 'solid-ui/components/resource-actions-menu'
import '~icons/lucide/folder-open'
import '~icons/lucide/folder'
import '~icons/lucide/layout-grid'
import '~icons/lucide/list'
import '~icons/lucide/chevron-down'
import '~icons/lucide/plus'
import '~icons/lucide/upload'
import '~icons/lucide/search'
import { getCreationPanes, getPaneLabel, isContainerResource, type FolderPaneResourceLogic } from '../../helpers'
import { resourceAccessCache } from '../../accessCache'
import { loadResourcePaneMenuItems } from '../../resourceActionItems'
import { error, warn } from '../../debug'
import styles from './FolderPaneStorageHeader.styles.css'

@customElement('folder-pane-storage-header')
export default class FolderPaneStorageHeader extends WebComponent {
  static styles = styles

  @property({ attribute: false })
  accessor subject: NamedNode | undefined = undefined

  @property({ attribute: false })
  accessor breadcrumbRoot: NamedNode | undefined = undefined

  @property({ attribute: false })
  accessor selectedResource: NamedNode | undefined = undefined

  @property({ attribute: false })
  accessor breadcrumbResource: NamedNode | undefined = undefined

  @property({ attribute: false })
  accessor browserContext: DataBrowserContext | undefined = undefined

  @property({ attribute: false })
  accessor paneList: PaneDefinition[] = []

  @property()
  accessor view: 'grid' | 'list' = 'grid'

  @property()
  accessor searchQuery = ''

  @property({ type: Boolean })
  accessor canCreate = false

  @property({ type: Boolean })
  accessor showViewControls = false

  @property({ reflect: true })
  accessor layout: LayoutMode = 'desktop'

  @state()
  accessor availablePanes: PaneDefinition[] = []

  @state()
  accessor resourceActionMenuItems: PaneMenuItem[] = []

  @state()
  accessor canManageAccess = false

  @state()
  accessor canDelete = false

  private availablePanesGeneration = 0
  private resourceActionsGeneration = 0
  private authSession: SolidLogic['authn']['authSession'] | undefined

  protected willUpdate (changedProperties: PropertyValues<this>) {
    if (changedProperties.has('browserContext')) {
      this.setAuthSession(this.isConnected ? this.browserContext?.session.logic.authn?.authSession : undefined)
    }
    if (changedProperties.has('paneList') || changedProperties.has('browserContext')) {
      const generation = ++this.availablePanesGeneration
      void login.filterAvailablePanes(this.paneList)
        .then(panes => {
          if (generation === this.availablePanesGeneration) {
            this.availablePanes = getCreationPanes(panes)
          }
        })
        .catch(err => error('Unable to load folder creation panes', err))
    }

    if (
      changedProperties.has('selectedResource') ||
      changedProperties.has('subject') ||
      changedProperties.has('browserContext')
    ) {
      void this.loadResourceActions()
    }
  }

  private setAuthSession (session: SolidLogic['authn']['authSession'] | undefined) {
    if (this.authSession === session) return
    const events = ['login', 'logout', 'sessionChange', 'sessionRestore'] as const
    for (const event of events) {
      this.authSession?.events.off(event, this.handleAuthChange)
      session?.events.on(event, this.handleAuthChange)
    }
    this.authSession = session
  }

  connectedCallback () {
    super.connectedCallback()
    this.setAuthSession(this.browserContext?.session.logic.authn?.authSession)
    if (this.hasUpdated) this.loadResourceActions()
  }

  disconnectedCallback () {
    this.resourceActionsGeneration++
    this.setAuthSession(undefined)
    super.disconnectedCallback()
  }

  private handleAuthChange = () => {
    void this.loadResourceActions()
  }

  private get displayedResource () {
    return this.selectedResource ?? this.subject
  }

  private async loadResourceActions () {
    const generation = ++this.resourceActionsGeneration
    const resource = this.displayedResource
    const context = this.browserContext
    this.resourceActionMenuItems = []
    this.canManageAccess = false
    this.canDelete = false
    if (!resource || !context) return

    const resourceLogic = context.session.logic.resource
    const folderPaneResourceLogic = resourceLogic as FolderPaneResourceLogic
    const accessMetadata = resourceLogic.fetchMetadataWithDelete(resource)
      .then((metadata) => ({
        canManageAccess: metadata.access.canManageAccess,
        canDelete: metadata.access.canDelete
      }))
      .catch(err => {
        warn('Unable to load storage-header access metadata', err)
        return { canManageAccess: false, canDelete: false }
      })

    try {
      const items = await loadResourcePaneMenuItems({
        resource,
        isContainer: isContainerResource(resource, folderPaneResourceLogic),
        context,
        resourceLogic: folderPaneResourceLogic,
        openPane: (subject, paneName, event) => {
          event.stopPropagation()
          this.dispatchEvent(new CustomEvent('resource-open-pane', {
            detail: { resource: subject, paneName },
            bubbles: true,
            composed: true
          }))
        },
        isCurrent: () => generation === this.resourceActionsGeneration && resource === this.displayedResource
      })
      if (items) this.resourceActionMenuItems = items
    } catch (err) {
      if (generation === this.resourceActionsGeneration) {
        warn('Unable to load storage-header pane actions', err)
      }
    } finally {
      const { canManageAccess, canDelete } = await accessMetadata
      if (generation === this.resourceActionsGeneration && resource === this.displayedResource) {
        this.canManageAccess = canManageAccess
        this.canDelete = canDelete
      }
    }
  }

  private openAccessControls = () => {
    const resource = this.displayedResource
    if (!resource) return
    resourceAccessCache.delete(resource.uri)
    showDialog(AccessControlModal, {
      props: { subjectUri: resource.uri, layout: this.layout },
      onClose: () => { void this.loadResourceActions() }
    })
  }

  private deleteResource = () => {
    const resource = this.displayedResource
    const context = this.browserContext
    if (!resource || !context || !this.canDelete) return

    requestResourceDeletion({
      logic: context.session.logic.resource,
      subject: resource,
      resourceName: this.getResourceLabel(resource),
      isContainer: resource.uri.endsWith('/'),
      eventTarget: this
    })
  }

  private get breadcrumbResources () {
    const root = this.breadcrumbRoot ?? this.subject
    const selected = this.breadcrumbResource ?? this.selectedResource
    if (!root || !selected) return root ? [root] : []

    const resources = [selected]
    let current = selected
    while (!current.sameTerm(root)) {
      const parent = current.dir()
      if (!parent || parent.sameTerm(current)) return [root, selected]
      resources.unshift(parent)
      current = parent
      if (resources.length > 32) return [root, selected]
    }
    return resources
  }

  private isHomeResource (resource: NamedNode) {
    try {
      const url = new URL(resource.uri)
      const pathSegments = url.pathname.split('/').filter(Boolean)
      return pathSegments.length === 0
    } catch {
      return false
    }
  }

  private getResourceLabel (resource: NamedNode) {
    if (this.isHomeResource(resource)) return 'Home'

    try {
      const pathSegments = new URL(resource.uri).pathname.split('/').filter(Boolean)
      return decodeURIComponent(pathSegments[pathSegments.length - 1] || resource.uri)
    } catch {
      return resource.uri
    }
  }

  private selectHome () {
    this.dispatchEvent(new CustomEvent('folder-pane-select-home', {
      bubbles: true,
      composed: true
    }))
  }

  private selectView (view: 'grid' | 'list') {
    this.dispatchEvent(new CustomEvent('folder-pane-change-view', {
      detail: { view },
      bubbles: true,
      composed: true
    }))
  }

  private selectResource (resource: NamedNode) {
    this.dispatchEvent(new CustomEvent('folder-pane-select-resource', {
      detail: { resource },
      bubbles: true,
      composed: true
    }))
  }

  private requestUpload () {
    this.dispatchEvent(new CustomEvent('folder-pane-upload', {
      bubbles: true,
      composed: true
    }))
  }

  private updateSearch (event: Event) {
    this.dispatchEvent(new CustomEvent('folder-pane-search', {
      detail: { query: (event.target as HTMLInputElement).value },
      bubbles: true,
      composed: true
    }))
  }

  private createPane (pane: PaneDefinition) {
    this.dispatchEvent(new CustomEvent('folder-pane-create-pane', {
      detail: { pane },
      bubbles: true,
      composed: true
    }))
  }

  render () {
    return html`
      <header class="folder-pane-storage-header">
        <nav class="folder-pane-storage-header-breadcrumbs" aria-label="Storage breadcrumb">
          <icon-lucide-folder-open aria-hidden="true"></icon-lucide-folder-open>
          <ol>
            ${this.breadcrumbResources.map((resource, index, resources) => {
              return html`
              <li>
                ${index > 0 ? html`<span class="separator" aria-hidden="true">/</span>` : nothing}
                ${index === resources.length - 1
                  ? html`<span aria-current="page">${this.getResourceLabel(resource)}</span>`
                  : html`
                      <button
                        type="button"
                        @click=${() => this.isHomeResource(resource) ? this.selectHome() : this.selectResource(resource)}
                      >${this.getResourceLabel(resource)}</button>
                    `}
              </li>
            `})}
          </ol>
        </nav>
        <div class="folder-pane-storage-header-toolbar">
          <label class="folder-pane-storage-header-search">
            <icon-lucide-search aria-hidden="true"></icon-lucide-search>
            <input
              aria-label="Search"
              type="search"
              .value=${this.searchQuery}
              @input=${this.updateSearch}
            >
          </label>
          ${this.displayedResource && this.browserContext ? html`
            <solid-ui-resource-actions-menu
              class="folder-pane-storage-header-resource-actions"
              .store=${this.browserContext.session.store}
              .subjectUri=${this.displayedResource.uri}
              .menuItems=${this.resourceActionMenuItems}
              .canManageAccess=${this.canManageAccess}
              .handleDeleteClick=${this.canDelete ? this.deleteResource : undefined}
              .showAccessInMenu=${true}
              .handleAccessClick=${this.openAccessControls}
            ></solid-ui-resource-actions-menu>
          ` : nothing}
          ${this.showViewControls ? html`
            <div class="folder-pane-storage-header-view-controls" role="group" aria-label="Container view">
              <div class=${`folder-pane-storage-header-view-toggle ${this.view === 'grid' ? 'is-selected' : ''}`}>
                <solid-ui-button
                  variant="ghost"
                  aria-label="Grid view"
                  aria-pressed=${String(this.view === 'grid')}
                  @click=${() => this.selectView('grid')}
                >
                  <icon-lucide-layout-grid slot="icon" aria-hidden="true"></icon-lucide-layout-grid>
                </solid-ui-button>
              </div>
              <div class=${`folder-pane-storage-header-view-toggle ${this.view === 'list' ? 'is-selected' : ''}`}>
                <solid-ui-button
                  variant="ghost"
                  aria-label="List view"
                  aria-pressed=${String(this.view === 'list')}
                  @click=${() => this.selectView('list')}
                >
                  <icon-lucide-list slot="icon" aria-hidden="true"></icon-lucide-list>
                </solid-ui-button>
              </div>
            </div>
          ` : nothing}
          ${this.canCreate ? html`<solid-ui-menu class="folder-pane-storage-header-add-menu" placement="bottom-end">
            <div slot="trigger" class="folder-pane-storage-header-add-trigger">
              <button
                type="button"
                class="folder-pane-storage-header-add-button"
                aria-label="Add"
                aria-haspopup="menu"
              >
                <icon-lucide-plus aria-hidden="true"></icon-lucide-plus>
                <span class="folder-pane-storage-header-add-label">Add</span>
                <icon-lucide-chevron-down class="folder-pane-storage-header-add-chevron" aria-hidden="true"></icon-lucide-chevron-down>
              </button>
            </div>
            ${this.availablePanes.map(pane => html`
              <solid-ui-menu-item @solid-ui-select=${() => this.createPane(pane)}>
                ${pane.icon
                  ? html`<img
                    slot="left-icon"
                    src=${String(pane.icon)}
                    alt=""
                  >`
                  : nothing}
                New ${getPaneLabel(pane)}
              </solid-ui-menu-item>
            `)}
            <solid-ui-menu-item @solid-ui-select=${this.requestUpload}>
              <icon-lucide-upload slot="left-icon" aria-hidden="true"></icon-lucide-upload>
              Upload
            </solid-ui-menu-item>
          </solid-ui-menu>` : nothing}
        </div>
      </header>
    `
  }
}
