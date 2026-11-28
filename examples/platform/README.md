# Expert platform composition example

This synthetic test demonstrates how a host composes the commerce and durable
artifact packages without giving either package financial or storage authority.
The host maps only a durably completed workflow to commerce success, persists
that output, records settlement and then replays it without executing stages or
publication again.

The in-memory ports are test fixtures, not production adapters. A production
application must implement atomic claims, leases, checkpoints, publication,
settlement, compensation and reconciliation in its own trusted persistence
boundary.
