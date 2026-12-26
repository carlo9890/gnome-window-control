// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// gi://St: widgets that only record what they are given.

class Widget {
    constructor(props) {
        this.visible = true;
        this.children = [];
        Object.assign(this, props);
    }

    add_child(child) {
        this.children.push(child);
    }
}
// Records what a repaint draws: each rectangle with the alpha it is filled with.
class DrawingArea extends Widget {
    constructor(props) {
        super(props);
        this.handlers = [];
        this.drawn = null;
    }
    connect(signal, callback) {
        this.handlers.push([signal, callback]);
        return this.handlers.length;
    }
    disconnect(id) {
        if (!this.handlers[id - 1])
            throw new Error(`bad drawing area handler id ${id}`);
        this.handlers[id - 1] = null;
    }
    repaint() {
        this.drawn = [];
        let alpha = null;
        const cr = {
            setSourceRGBA: (r, g, b, a) => (alpha = a),
            rectangle: (x, y, width, height) => this.drawn.push({ x, y, width, height, alpha }),
            fill: () => {},
            $dispose: () => (this.disposed = true),
        };
        this.get_context = () => cr;
        this.get_surface_size = () => [16, 10];
        this.get_theme_node = () => ({ get_foreground_color: () => ({ red: 255, green: 255, blue: 255 }) });
        for (const handler of this.handlers) {
            if (handler?.[0] === 'repaint')
                handler[1](this);
        }
    }
}
export default { Widget, DrawingArea, Icon: class extends Widget {}, Label: class extends Widget {} };
