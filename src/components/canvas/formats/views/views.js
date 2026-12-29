/**
 * Views: other ways one Thing on the canvas can be drawn, beside its plain node.
 *
 * Two families. Views of the Thing itself: Text (its bio, as a readable block)
 * and Image (its image, large, with its name small). And a view of what it is
 * made of: List (an outline of its definition web's Things, which you can also
 * write in). The Formula is the other "what it is made of" view; it lives on a
 * Thing-group (formats/formula) and is offered beside these in the view picker.
 *
 * A view belongs to one placement of a Thing, not to the Thing everywhere: it
 * is saved on the instance (`instance.view`, `redstring:view` in the file), the
 * way a node's format is. Every view is read from the Thing and its web each
 * time it is drawn, so it can never disagree with them.
 */

/** The views a node can be drawn in, besides its plain node ('thing'). */
export const NODE_VIEWS = ['text', 'image', 'list'];

/** Every choice in the view picker, in grid order. 'formula' makes an equation. */
export const PICKER_VIEWS = ['thing', 'text', 'image', 'list', 'formula'];

export const VIEW_LABELS = {
  thing: 'Thing',
  text: 'Text',
  image: 'Image',
  list: 'List',
  formula: 'Formula',
};

export const VIEW_HINTS = {
  thing: 'Its name, as a node',
  text: 'Its bio, to read',
  image: 'Its image, large',
  list: 'What it is made of, as an outline',
  formula: 'An equation',
};

export const isNodeView = (view) => NODE_VIEWS.includes(view);

/**
 * The view a hydrated node is drawn in, or null for its plain node. A node
 * that stands for a Thing-group (its anchor) or is opened in place shows its
 * web instead, so it is never drawn as a view.
 */
export function nodeViewOf(node) {
  if (!node || !isNodeView(node.view)) return null;
  if (node.isGroupAnchor || node.openDefinition) return null;
  return node.view;
}
