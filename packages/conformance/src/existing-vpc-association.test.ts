// Existing-VPC mode return path (S9): the namespace zone association is ordered after both of its ends, and the
// return routes stay scoped to the listed service route tables.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './support.js';

const net = read('landing-zones/aws/network.tf');
const block = (type: string, name: string) => net.match(new RegExp(`resource "${type}" "${name}" \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';

describe('AWS landing zone existing-VPC association and return routes', () => {
  it('aws_route53_zone_association depends_on the namespace and the island VPC', () => {
    const b = block('aws_route53_zone_association', 'island');
    assert.notEqual(b, '', 'aws_route53_zone_association.island must exist');
    assert.match(b, /depends_on\s*=\s*\[[^\]]*aws_service_discovery_private_dns_namespace\.factory[^\]]*\]/);
    assert.match(b, /depends_on\s*=\s*\[[^\]]*aws_vpc\.island[^\]]*\]/);
    assert.match(b, /zone_id\s*=\s*aws_service_discovery_private_dns_namespace\.factory\.hosted_zone/);
    assert.match(b, /count\s*=\s*var\.existing_vpc_id != null && var\.existing_vpc_service_placement == "existing" \? 1 : 0/);
  });
  it('return routes are one per unique listed table, to the island CIDR via the peering, and absent in default mode', () => {
    const b = block('aws_route', 'service_to_island');
    assert.match(b, /for_each\s*=\s*!local\.service_in_existing_vpc \? toset\(\[\]\) : toset\(distinct\(var\.existing_service_route_table_ids\)\)/);
    assert.match(b, /destination_cidr_block\s*=\s*var\.island_vpc_cidr/);
    assert.match(b, /vpc_peering_connection_id\s*=\s*aws_vpc_peering_connection\.island\[0\]\.id/);
    assert.doesNotMatch(b, /gateway_id|0\.0\.0\.0\/0/);
  });
});
