// Per-packet logs are useful when debugging the protocol, but they cost CPU and flood the logs.
export const debug = process.env.EASYTIER_DEBUG === '1' ? (...args) => console.log(...args) : () => {};
