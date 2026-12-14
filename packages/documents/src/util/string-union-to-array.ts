type ValueOf<T> = T[keyof T];
type NonEmptyArray<T> = [T, ...T[]];
type MustInclude<T, U extends T[]> = [T] extends [ValueOf<U>] ? U : never;

/**
 * Returns a function that builds a tuple from the supplied values. At compile
 * time, it checks that every member of the string union is included and no
 * other values are allowed.
 */
export function stringUnionToArray<T extends string>() {
    return <U extends NonEmptyArray<T>>(...elements: MustInclude<T, U>) => elements;
}
