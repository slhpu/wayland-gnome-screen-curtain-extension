import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';
import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// Helper to build a GObject ParamSpec with consistent flags
const genParam = (type, name, ...dflt) =>
    GObject.ParamSpec[type](name, name, name, GObject.ParamFlags.READWRITE, ...dflt);

// Custom row for capturing a GTK accelerator. Defined before use so the class exists
// by the time fillPreferencesWindow() runs.
const ShortcutSettingWidget = GObject.registerClass({
    Properties: {
        shortcut: genParam('string', 'shortcut', '')
    },
    Signals: {
        changed: { param_types: [GObject.TYPE_STRING] }
    }
}, class ShortcutSettingWidget extends Adw.ActionRow {
    constructor(settings, key, label, sublabel) {
        super({
            title: label,
            subtitle: sublabel,
            activatable: true
        });

        this._key = key;
        this._settings = settings;
        this._description = sublabel;
        this._editor = null;

        // Shows the current accelerator as keycaps on the right side of the row
        this.shortcutBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            halign: Gtk.Align.CENTER,
            spacing: 5,
            hexpand: false,
            vexpand: false
        });

        this.shortLabel = new Adw.ShortcutLabel({
            disabled_text: _('Not set'),
            valign: Gtk.Align.CENTER,
            hexpand: false,
            vexpand: false
        });
        this.shortcutBox.append(this.shortLabel);

        // Enter or a click on the row opens the capture dialog
        this.connect('activated', this._onActivated.bind(this));

        // Keep the label in sync with the 'shortcut' property
        this.bind_property('shortcut', this.shortLabel, 'accelerator', GObject.BindingFlags.DEFAULT);

        // Screen readers do not read suffix widgets, so mirror the shortcut into the visible
        // subtitle (which Orca does read) whenever it changes
        this.connect('notify::shortcut', () => this._updateSubtitle());

        const [savedAccel] = this._settings.get_strv(this._key);
        this.shortcut = savedAccel || '';
        this._updateSubtitle();

        this.add_suffix(this.shortcutBox);
    }

    // Show the current shortcut in the subtitle so Orca speaks it when the row is focused
    _updateSubtitle() {
        let current = _('not set');
        if (this.shortcut) {
            const [ok, keyval, mods] = Gtk.accelerator_parse(this.shortcut);
            if (ok && keyval)
                current = Gtk.accelerator_get_label(keyval, mods);
        }

        // Subtitles are parsed as Pango markup, so escape characters such as < and &
        this.subtitle = GLib.markup_escape_text(
            `${_('Current shortcut:')} ${current}. ${this._description}`, -1);
    }

    // True if a non-empty accelerator is stored in GSettings
    isAcceleratorSet() {
        const [val] = this._settings.get_strv(this._key);
        return Boolean(val && val.trim() !== '');
    }

    // Clear the shortcut (used by the delete button in the group header)
    resetAccelerator() {
        this.clearShortcut();
    }

    // Open a small modal dialog that waits for the new key combination
    _onActivated() {
        // If the dialog is somehow already open, just move focus back into it
        if (this._editor) {
            this._editor.grab_focus();
            return;
        }

        const ctl = new Gtk.EventControllerKey();

        const content = new Adw.StatusPage({
            title: _('New accelerator…'),
            description: `${this._description}. ${_('Press Escape to cancel, or Backspace or Delete to clear.')}`,
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic'
        });

        // On-screen buttons: a mouse, keyboard and screen reader way to leave or clear that does
        // NOT depend on the key capture below, so the dialog can never trap the user.
        const cancelButton = new Gtk.Button({
            label: _('Cancel'),
            css_classes: ['pill']
        });
        const clearButton = new Gtk.Button({
            label: _('Clear Shortcut'),
            css_classes: ['pill', 'destructive-action']
        });
        cancelButton.connect('clicked', () => this._closeEditor());
        clearButton.connect('clicked', () => this.clearShortcut());

        const buttonBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.CENTER
        });
        buttonBox.append(cancelButton);
        buttonBox.append(clearButton);
        content.child = buttonBox;
        this._editorPage = content;

        // Adw.Dialog has no titlebar of its own: wrap the content in a ToolbarView with a
        // HeaderBar so there is a title and a close button.
        const toolbar = new Adw.ToolbarView({ content });
        toolbar.add_top_bar(new Adw.HeaderBar());

        // Adw.Dialog is modal and attached to its parent by present(), so no transient_for
        this._editor = new Adw.Dialog({
            title: _('Set shortcut'),
            content_width: 480,
            content_height: 320,
            child: toolbar
        });

        // Forget the references once the dialog has closed ('closed' fires after any close,
        // including the header bar button and Escape)
        const editor = this._editor;
        editor.connect('closed', () => {
            if (this._editor === editor)
                this._editor = null;
            this._editorPage = null;
        });

        // CAPTURE phase: this controller sees every key BEFORE any child widget (such as the
        // header bar's close button or the buttons above), so Escape, Backspace and Delete
        // can never be swallowed
        ctl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
        this._editor.add_controller(ctl);
        ctl.connect('key-pressed', this._onKeyPressed.bind(this));
        this._editor.present(this.get_root());
    }

    // Safely close the dialog if it exists
    _closeEditor() {
        const editor = this._editor;
        if (editor) {
            // Clear the references first, then close the dialog
            this._editor = null;
            this._editorPage = null;
            editor.close();
        }
    }

    // GTK4 key-pressed handler: (controller, keyval, keycode, state)
    _onKeyPressed(_controller, keyval, keycode, state) {
        // Keep only the modifiers GTK cares about and ignore Caps Lock
        let mask = state & Gtk.accelerator_get_default_mod_mask();
        mask &= ~Gdk.ModifierType.LOCK_MASK;

        // Plain Escape cancels without changing anything
        if (!mask && keyval === Gdk.KEY_Escape) {
            this._closeEditor();
            return Gdk.EVENT_STOP;
        }

        // Unmodified Backspace or Delete clears the shortcut
        if (mask === 0 && (keyval === Gdk.KEY_BackSpace ||
                           keyval === Gdk.KEY_Delete ||
                           keyval === Gdk.KEY_KP_Delete)) {
            this.clearShortcut();
            return Gdk.EVENT_STOP;
        }

        // Because we capture keys first, let plain Tab / Shift+Tab and Enter / Space through
        // so a keyboard user can still move to and press the Cancel and Clear buttons.
        const isNavigationKey = (keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_ISO_Left_Tab) &&
            (mask === 0 || mask === Gdk.ModifierType.SHIFT_MASK);
        const isActivateKey = mask === 0 &&
            (keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter || keyval === Gdk.KEY_space);
        if (isNavigationKey || isActivateKey) {
            return Gdk.EVENT_PROPAGATE;
        }

        // Ignore combinations that cannot be used as a global shortcut
        if (!this.isValidBinding(mask, keycode, keyval) || !this.isValidAccel(mask, keyval)) {
            return Gdk.EVENT_STOP;
        }

        this.saveShortcut(keyval, keycode, mask);
        return Gdk.EVENT_STOP;
    }

    // Write the accelerator to the property and GSettings without touching the dialog
    _writeShortcut(accel) {
        this.shortcut = accel;
        this.emit('changed', this.shortcut);
        // An empty list means "disabled"; [''] would be an invalid accelerator string
        this._settings.set_strv(this._key, this.shortcut ? [this.shortcut] : []);
    }

    // Store a newly captured shortcut and close the dialog
    saveShortcut(keyval, keycode, mask) {
        this._writeShortcut(Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask));
        this._closeEditor();
    }

    // Clear the shortcut but leave the dialog open so a new one can be captured right away.
    // Also safe to call when no dialog is open (the header delete buttons).
    clearShortcut() {
        this._writeShortcut('');

        if (this._editorPage) {
            const msg = _('Shortcut cleared. Press a new key combination, or choose Cancel to close.');
            this._editorPage.description = msg;

            // Changing a label's text does not make Orca speak it, so announce it explicitly.
            // A short delay lets the Backspace/Delete key echo finish first, and HIGH priority
            // makes sure the message is not dropped.
            const page = this._editorPage;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                if (this._editorPage === page)
                    page.announce(msg, Gtk.AccessibleAnnouncementPriority.HIGH);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // Keys that are never valid as (part of) a shortcut
    keyvalIsForbidden(keyval) {
        return [
            Gdk.KEY_Home,
            Gdk.KEY_Left,
            Gdk.KEY_Up,
            Gdk.KEY_Right,
            Gdk.KEY_Down,
            Gdk.KEY_Page_Up,
            Gdk.KEY_Page_Down,
            Gdk.KEY_End,
            Gdk.KEY_Tab,
            Gdk.KEY_KP_Enter,
            Gdk.KEY_Return,
            Gdk.KEY_Mode_switch
        ].includes(keyval);
    }

    // Same rules GNOME Settings uses: a modifier is required, and Shift alone with a
    // letter, digit or navigation key is not enough
    isValidBinding(mask, keycode, keyval) {
        return !(mask === 0 || (mask === Gdk.ModifierType.SHIFT_MASK && keycode !== 0 &&
                 ((keyval >= Gdk.KEY_a && keyval <= Gdk.KEY_z) ||
                  (keyval >= Gdk.KEY_A && keyval <= Gdk.KEY_Z) ||
                  (keyval >= Gdk.KEY_0 && keyval <= Gdk.KEY_9) ||
                  (keyval === Gdk.KEY_space && mask === 0) || this.keyvalIsForbidden(keyval)))
        );
    }

    // Let GTK confirm the accelerator is valid (Tab with a modifier is allowed as well)
    isValidAccel(mask, keyval) {
        return Gtk.accelerator_valid(keyval, mask) || (keyval === Gdk.KEY_Tab && mask !== 0);
    }
});

export default class ScreenCurtainPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        // Keep the settings object alive for as long as the window exists
        window._settings = settings;

        // Signal handler ids to disconnect when the window closes
        const signalIds = [];

        // A page title and icon are what libadwaita shows in the view switcher / search
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic'
        });

        // 1. Curtain toggle shortcut
        this._addShortcutGroup(page, settings, signalIds, {
            key: 'curtain-shortcut',
            groupTitle: _('Screen Curtain Toggle Shortcut'),
            rowTitle: _('Screen Curtain Toggle Keybind'),
            deleteLabel: _('Delete screen curtain toggle shortcut')
        });

        // 2. Status announcement shortcut
        this._addShortcutGroup(page, settings, signalIds, {
            key: 'status-shortcut',
            groupTitle: _('Screen Curtain Status Announcement Shortcut'),
            rowTitle: _('Screen Curtain Status Announcement Keybind'),
            deleteLabel: _('Delete screen curtain status shortcut')
        });

        // 3. Mouse visibility shortcut
        this._addShortcutGroup(page, settings, signalIds, {
            key: 'mouse-shortcut',
            groupTitle: _('Mouse Visibility Shortcut'),
            rowTitle: _('Mouse Visibility Keybind'),
            deleteLabel: _('Delete mouse visibility shortcut')
        });

        // 4. Pointer inhibition
        const inhibitionGroup = new Adw.PreferencesGroup({
            title: _('Pointer Behavior'),
            description: _('Configure mouse cursor hiding and safety behaviour when the curtain is active')
        });

        const inhibitionRow = new Adw.SwitchRow({
            title: _('Enable Pointer Inhibition & Custom Cursor'),
            subtitle: _('Hides system cursor and enables custom mouse handling when curtain is active')
        });

        // Two-way binding between the switch and the GSettings boolean
        settings.bind('pointer-inhibition', inhibitionRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        inhibitionGroup.add(inhibitionRow);
        page.add(inhibitionGroup);

        // 5. Voice rate
        const speechGroup = new Adw.PreferencesGroup({
            title: _('Voice Rate Settings')
        });

        const rateRow = new Adw.ActionRow({
            title: _('Voice Rate Adjustment'),
            subtitle: _('Alters the speech rate of the speech dispatcher voice output using up/down arrows or page up/page down')
        });

        // -100 (slowest) to 100 (fastest), the range spd-say accepts; 0 is the default rate
        const adjustment = new Gtk.Adjustment({
            lower: -100,
            upper: 100,
            step_increment: 1,
            page_increment: 5
        });

        const scale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment,
            digits: 0,
            value_pos: Gtk.PositionType.RIGHT,
            draw_value: true,
            hexpand: true,
            valign: Gtk.Align.CENTER,
            width_request: 200
        });
        // Give the slider a name for screen readers (the row title is not inherited)
        scale.update_property([Gtk.AccessibleProperty.LABEL], [_('Voice rate')]);

        // Two-way binding; GSettings converts between the int key and the double value
        settings.bind('speech-rate', adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);

        rateRow.add_suffix(scale);
        // Clicking or activating the row now focuses the slider
        rateRow.activatable_widget = scale;
        speechGroup.add(rateRow);
        page.add(speechGroup);

        // Disconnect our settings handlers when the window closes so they do not outlive
        // the widgets they update
        window.connect('close-request', () => {
            signalIds.forEach(id => settings.disconnect(id));
            return false;
        });

        window.add(page);
    }

    // Build one preferences group containing a shortcut row and a delete button in its header.
    _addShortcutGroup(page, settings, signalIds, { key, groupTitle, rowTitle, deleteLabel }) {
        // Icon-only button that clears the shortcut; flat style fits a group header
        const deleteButton = new Gtk.Button({
            icon_name: 'edit-delete-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            hexpand: false,
            vexpand: false,
            tooltip_text: deleteLabel
        });
        // Icon-only buttons need an explicit accessible label for screen readers
        deleteButton.update_property([Gtk.AccessibleProperty.LABEL], [deleteLabel]);

        const group = new Adw.PreferencesGroup({
            title: groupTitle,
            header_suffix: deleteButton
        });

        const shortcutRow = new ShortcutSettingWidget(
            settings,
            key,
            rowTitle,
            _('Press Enter to set or change shortcut')
        );

        // The delete button is only useful while a shortcut is actually set
        const syncDeleteButton = () => {
            deleteButton.visible = shortcutRow.isAcceleratorSet();
        };
        syncDeleteButton();

        deleteButton.connect('clicked', () => {
            shortcutRow.resetAccelerator();
            // The button hides itself now, so move focus to the shortcut row instead of
            // letting it fall to nowhere (important for keyboard and screen reader users)
            shortcutRow.grab_focus();
        });

        // Keep the button in step with changes made elsewhere (dconf, another window)
        signalIds.push(settings.connect(`changed::${key}`, syncDeleteButton));

        group.add(shortcutRow);
        page.add(group);
    }
}
