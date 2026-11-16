# Accountable Nodes Registry

This directory contains the essential registry data for Proof of Collaboration (PoC) consensus, defining which business entities are authorized to participate in block creation and validation.

## Registry Structure

### accountable-nodes.json
The main registry file containing all accountable business entities. Each entry includes:

#### Required Fields (per PoC specification)
- **businessName**: Legal name of the collaborating business
- **registrationNumber**: Official business registration number  
- **jurisdiction**: Legal jurisdiction (country/state)
- **businessAddress**: Complete business address
- **businessAssets**: Proof of business assets and financial capability
- **pkiCertificate**: PKI certificate details and signature information
- **delegatedOfficers**: Names and digital signatures of authorized officers
- **bindingContract**: Legal binding contract details and signatures

#### Additional Operational Fields
- **nodeId**: Unique identifier for blockchain operations
- **status**: Current operational status (active/inactive/suspended)
- **depositAmount**: Required deposit for block creation (D ≥ 2×TV)
- **whitelistStatus**: Approval status for consensus participation
- **timestamps**: Creation and verification dates

## Certificate Management

### Directory Structure
```
registry/
├── certificates/          # Public X.509 certificates and CSRs
│   ├── dev-ca.pem        # Development Certificate Authority
│   ├── streembit-limited.pem
│   └── streembit-foundation.pem
├── private/              # Private keys (DO NOT COMMIT)
│   ├── dev-ca-key.pem
│   ├── streembit-limited-key.pem
│   └── streembit-foundation-key.pem
└── accountable-nodes.json # Registry data
```

### Development Phase
- Self-signed X.509 certificates for development and testing
- **Public certificates** stored in `certificates/` subdirectory
- **Private keys** stored in `private/` subdirectory (excluded from git)
- Certificate hashes referenced in registry entries

### Production Phase  
- Real business certificates issued by recognized Certificate Authorities
- Certificate validation against public CA chains
- Legal enforceability under existing PKI frameworks

## Data Integrity

This registry data is:
- **Version controlled**: All changes tracked in Git history
- **Publicly auditable**: Anyone can verify accountable entities
- **Immutable by design**: Changes require consensus and legal validation
- **Transparent**: Essential for PoC trust model

## Usage

The registry is loaded by:
```typescript
import { AccountabilityRegistry } from '../src/poc/registry';
const registry = await AccountabilityRegistry.load();
```

## Governance

Registry updates require:
1. Legal validation of business credentials
2. Certificate authority verification  
3. Community consensus (in production)
4. Binding contract execution
5. Git commit with proper attribution

---

**Note**: Current entries are development entities with mock data for testing the PoC workflow. Production deployment requires real business entities with verified credentials and CA-issued certificates.