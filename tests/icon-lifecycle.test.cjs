// Run with: node --test tests/icon-lifecycle.test.cjs
// Exercise the extension's lifecycle code without modifying a running Shell.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..',
    'dynamic-calendar-and-clocks-icons-reborn@thecalamityjoe87.github.com',
    'extension.js'), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace('export default class', 'class');

class Signals {
    handlers = new Map();
    nextId = 1;
    connect(signal, callback) {
        const id = this.nextId++;
        this.handlers.set(id, {signal, callback});
        return id;
    }
    disconnect(id) {
        assert.ok(this.handlers.delete(id), `signal ${id} disconnected once`);
    }
    emit(signal) {
        for (const {signal: name, callback} of [...this.handlers.values()]) {
            if (name === signal)
                callback(this);
        }
    }
}

class Actor extends Signals {
    stage = null;
    mapped = false;
    destroyed = false;
    repaints = 0;
    get_stage() { return this.stage; }
    has_style_class_name() { return false; }
    get_theme_node() { return {get_icon_style: () => 2}; }
    set_size() {}
    set_name() {}
    set_icon_size() {}
    set_child(child) { this.child = child; }
    add_child() {}
    set_scale() {}
    set_gicon(icon) { this.gicon = icon; }
    queue_repaint() {
        assert.equal(this.destroyed, false);
        this.repaints++;
    }
    destroy() {
        assert.equal(this.destroyed, false, 'actor destroyed once');
        this.emit('destroy');
        this.destroyed = true;
    }
    map() {
        this.stage = {};
        this.mapped = true;
        this.emit('notify::mapped');
    }
    detach() {
        this.stage = null;
        this.mapped = false;
        this.emit('notify::mapped');
        this.emit('stage-views-changed');
    }
}

function fixture() {
    const timers = new Map();
    let nextTimer = 1;
    const addTimer = (_priority, _delay, callback) => {
        const id = nextTimer++;
        timers.set(id, callback);
        return id;
    };
    const client = new Signals();
    const cache = new Signals();
    const theme = {load_stylesheet() {}, unload_stylesheet() {}};
    const context = vm.createContext({
        console, TextDecoder, Extension: class {},
        Main: {overview: {}},
        Shell: {App: class {
            constructor(id) { this.id = id; }
            get_id() { return this.id; }
            create_icon_texture() { return new Actor(); }
        }},
        IconGrid: {IconGridLayout: class {}},
        Gio: {File: class {}, _promisify() {}},
        GLib: {
            timeout_add: addTimer, timeout_add_seconds: addTimer,
            source_remove(id) { assert.ok(timers.delete(id), `timer ${id} removed once`); },
        },
        Clutter: {Orientation: {VERTICAL: 1}},
        St: {
            DrawingArea: Actor, Bin: Actor, Icon: Actor, BoxLayout: Actor, Label: Actor,
            ThemeContext: {get_for_stage: () => ({scale_factor: 1, get_theme: () => theme})},
            TextureCache: {get_default: () => cache},
        },
        global: {stage: {}},
        client, timers, cache,
    });
    const run = code => vm.runInContext(code, context);
    run(source);
    run(`weatherClient = client;
        themeData = {};
        getForecast = () => null;
        getWeatherImage = name => name;
        settings = new (class { disconnect() {} })();
        textureHandler = cache.connect('icon-theme-changed', () => {});`);
    const flush = () => {
        for (const [id, callback] of [...timers]) {
            if (!callback())
                timers.delete(id);
        }
    };
    return {run, timers, client, context, flush};
}

test('calendar and clock previews survive detachment until their owner destroys them', () => {
    const {run, timers, context, flush} = fixture();
    for (const size of [24, 32, 48, 96, -1]) {
        context.size = size;
        const icon = run("newIcon(size, 'calendar', () => {})");
        icon.map();
        icon.detach();
        assert.equal(icon.destroyed, false);
        flush();
        assert.equal(icon.repaints, 2);
        icon.map();
        icon.destroy();
        assert.equal(timers.size, 0);
        assert.equal(run('calendarClocksIcons.length'), 0);
    }
});

for (const background of [true, false]) {
    test(`weather retries on mapping and remapping (background=${background})`, () => {
        const {run, client, timers, flush} = fixture();
        run(`showBackground = ${background}`);
        const icon = run('newWeatherIcon(24)');
        const image = background ? icon.image : icon;
        flush(); // The initial one-shot runs before attachment.
        assert.equal(image.gicon, undefined);
        icon.map();
        assert.equal(image.gicon, 'weather-none-symbolic');
        icon.detach();
        assert.equal(icon.destroyed, false);
        image.gicon = undefined;
        icon.map();
        assert.equal(image.gicon, 'weather-none-symbolic');
        icon.destroy();
        assert.equal(client.handlers.size, 0);
        assert.equal(icon.handlers.size, 0);
        assert.equal(timers.size, 0);
        assert.equal(run('weatherIcons.length'), 0);
    });
}

test('theme completion refreshes weather that mapped before assets were ready', async () => {
    const {run, context} = fixture();
    context.themeJson = new TextEncoder().encode('{}');
    run(`themeData = null;
        showBackground = false;
        settings.get_string = () => 'Adwaita';
        Me = {path: '/extension'};
        Gio.File.new_for_path = () => ({
            query_exists: () => true,
            load_contents_async: async () => [themeJson],
        });
        loadSurfaces = () => {};`);
    const icon = run('newWeatherIcon(24)');
    icon.map();
    assert.equal(icon.gicon, undefined);
    await run('loadTheme()');
    assert.equal(icon.gicon, 'weather-none-symbolic');
    icon.destroy(); // Also cancels its pending initial repaint.
});

test('disable destroys every tracked icon and releases each resource once', () => {
    const {run, timers, client} = fixture();
    const icons = run(`[
        newIcon(24, 'calendar', () => {}),
        newIcon(24, 'clocks', () => {}),
        newWeatherIcon(24), newWeatherIconWithoutBackground(24),
    ]`);
    run('weatherTimeout = GLib.timeout_add_seconds(0, 30, () => true)');
    run('destroyObjects()');
    for (const icon of icons)
        assert.equal(icon.destroyed, true);
    assert.equal(timers.size, 0);
    assert.equal(client.handlers.size, 0);
    assert.equal(run('calendarClocksIcons.length + weatherIcons.length'), 0);
});

test('enable/disable rebuild Shell-owned icons through the nested overview controls', () => {
    const {run, context, timers} = fixture();
    const makeOwner = create => ({
        icon: null,
        update() {
            if (this.icon)
                this.icon.destroy();
            this.icon = create();
        },
    });
    const apps = ['org.gnome.Calendar.desktop', 'org.gnome.clocks.desktop',
        'org.gnome.Weather.desktop'].map(id => new context.Shell.App(id));
    const items = apps.map(app => ({_id: app.get_id(),
        icon: makeOwner(() => app.create_icon_texture(96))}));
    const folder = {view: {_orderedItems: items}, icon: makeOwner(() => {
        const preview = new Actor();
        preview.children = apps.map(app => app.create_icon_texture(24));
        preview.destroy = () => {
            preview.children.forEach(child => child.destroy());
            Actor.prototype.destroy.call(preview);
        };
        return preview;
    })};
    const topLevel = {_id: apps[0].get_id(),
        icon: makeOwner(() => apps[0].create_icon_texture(96))};
    const dashIcon = makeOwner(() => apps[1].create_icon_texture(48));
    context.Main.overview._overview = {_controls: {
        _appDisplay: {_orderedItems: [topLevel], _folderIcons: [folder]},
        dash: {_box: {get_children: () => [{child: {
            _delegate: {app: apps[1]}, icon: dashIcon,
        }}]}},
    }};
    // Replace service setup only; exercise the real enable(), disable(),
    // redisplayIcons(), texture factory and destroy handlers.
    context.Signals = Signals;
    run(`Gio.Cancellable = class { cancel() {} };
        createWeatherClient = () => {
            weatherClient = new Signals();
            weatherTimeout = GLib.timeout_add_seconds(0, 30, () => true);
        };
        loadSettings = () => {
            settings = new Signals();
            themeData = {};
            enableCalendar = enableClocks = enableWeather = showBackground = true;
            textureHandler = cache.connect('icon-theme-changed', () => {});
        };
        createTemperatureUnitMonitor = () => {};
        loadTheme = () => {};
        const extension = new DynamicIconsExtension();`);

    for (let cycle = 0; cycle < 3; cycle++) {
        run('extension.enable()');
        assert.ok(folder.icon.icon, 'folder preview is rebuilt on enable');
        const dynamic = [...items.map(item => item.icon.icon),
            ...folder.icon.icon.children, topLevel.icon.icon, dashIcon.icon];
        assert.ok(dynamic.every(icon => icon.timeout != null && !icon.destroyed));
        assert.equal(run('calendarClocksIcons.length + weatherIcons.length'), 8);

        run('extension.disable()');
        const replacements = [...items.map(item => item.icon.icon),
            ...folder.icon.icon.children, topLevel.icon.icon, dashIcon.icon];
        assert.ok(dynamic.every(icon => icon.destroyed));
        assert.ok(replacements.every(icon => !icon.destroyed && icon.timeout == null),
            'Shell keeps live static replacements after disable');
        assert.equal(timers.size, 0);
    }
});
