export function extendPrismaClient<Client extends object>(client: Client, extension: object, originalMethods: readonly PropertyKey[]): Client {
  const extend: unknown = Reflect.get(client, '$extends', client);
  if (typeof extend !== 'function') throw new TypeError('Prisma client must support $extends');
  const extended: unknown = Reflect.apply(extend, client, [extension]);
  if (!extended || typeof extended !== 'object') throw new TypeError('Prisma extension returned no client');
  return new Proxy(client, {
    get(target, property) {
      const source = originalMethods.includes(property) ? target : extended;
      const member: unknown = Reflect.get(source, property, source);
      return typeof member === 'function' ? member.bind(source) : member;
    },
  });
}
