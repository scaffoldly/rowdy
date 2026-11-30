/**
 * A method as ClassMethodDecoratorContext takes one: `this` and any arguments. A decorator that takes
 * it as M and returns M keeps a generic method's type parameters.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyMethod<This, R = unknown> = (this: This, ...args: any) => R;
