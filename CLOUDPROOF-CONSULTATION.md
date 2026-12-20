# CloudProof — Infrastructure Decision Intelligence

## Project Vision, Technical Architecture and Independent Review Brief

**Stage:** Functional research prototype with an integrated offline product  
**Domain:** Cloud infrastructure, Kubernetes, distributed systems, optimization and reliability engineering

---

**For reviewers.** Start with [the decision example](#18-the-first-product-decision-to-test), [run the public demo](#21-how-to-inspect-the-public-review-build), then answer [three review questions](#22-questions-for-the-independent-reviewer). The full prototype, public demo and proposed enterprise architecture have different scopes.

## 1. Executive Summary

CloudProof is an infrastructure decision intelligence platform designed to answer a fundamental question:

> Before changing a production system, can we determine whether the proposed change is safe, beneficial and sufficiently supported by evidence?

Modern infrastructure teams have access to extensive monitoring, observability, deployment automation and optimization tools. However, deciding what change to make, understanding its consequences and establishing confidence before deployment remain difficult engineering problems.

CloudProof aims to bring those activities into a unified decision-making system.

It combines infrastructure modeling, dependency analysis, constrained optimization, verification planning, statistical evaluation and evidence tracking to help engineers make defensible infrastructure decisions.

The long-term ambition is to become a trusted decision layer between infrastructure observability and infrastructure execution.

---

## 2. The Problem We Are Trying to Solve

Consider a company running hundreds of Kubernetes workloads.

Its engineers encounter questions such as:

- Can we reduce CPU limits by 40% without violating latency objectives?
- Can we consolidate workloads onto fewer nodes?
- What happens if we remove a node pool?
- Can we safely change the number of replicas?
- Which services could be affected by a deployment?
- Will a proposed configuration survive a traffic spike?
- What evidence is missing before we can approve this change?
- What is the cheapest reliable way to obtain that evidence?
- Can we safely roll back if something goes wrong?

Answering these questions typically requires engineers to combine information from multiple systems.

| System | Information provided |
|---|---|
| Kubernetes | Current infrastructure configuration |
| Prometheus | Resource utilization and performance |
| Grafana | Operational dashboards |
| OpenTelemetry | Service interactions and traces |
| Terraform | Infrastructure definitions |
| Argo CD | Deployment state |
| CI/CD pipelines | Build and deployment history |
| Cloud billing systems | Infrastructure expenditure |
| Incident management systems | Historical failures |

The engineer must manually interpret these sources, reason about dependencies, estimate consequences and decide whether additional testing is necessary.

This becomes increasingly difficult as infrastructure grows.

CloudProof seeks to automate the reasoning and evidence-management portions of this workflow while keeping operational authority with the engineering team.

---

## 3. The Core Idea

CloudProof treats an infrastructure change as a decision under uncertainty.

Every proposed change has:

1. A current system state.
2. A proposed future state.
3. Expected benefits.
4. Operational constraints.
5. Potential failure modes.
6. Available evidence.
7. Missing evidence.
8. A verification budget.
9. A decision that must eventually be made.

The platform attempts to determine:

- Which changes are worth considering?
- Which changes can already be rejected?
- Which changes have sufficient supporting evidence?
- Which uncertainties matter to the final decision?
- Which verification actions should be performed next?
- When should the system abstain from recommending anything?

A central design principle is that uncertainty must remain visible.

If CloudProof cannot establish whether a change is safe, it should explain why and identify the evidence required to resolve that uncertainty.

---

## 4. Example Real-World Use Case

### Scenario

A company operates a payments service on Kubernetes.

Its current configuration is:

| Parameter | Current value |
|---|---:|
| Replicas | 10 |
| CPU request per replica | 1000m |
| CPU limit per replica | 2000m |
| Memory request | 2 GiB |
| Memory limit | 4 GiB |
| P99 latency objective | 200 ms |
| Maximum error rate | 0.1% |

The infrastructure team suspects that the service is overprovisioned.

CloudProof generates several candidate changes.

| Candidate | CPU request | CPU limit | Potential benefit |
|---|---:|---:|---|
| A | 900m | 1800m | Small reduction |
| B | 750m | 1500m | Moderate reduction |
| C | 500m | 1000m | Significant reduction |
| D | 250m | 750m | Aggressive reduction |

The platform evaluates each candidate independently.

### Verification dimensions

- Can Kubernetes schedule the workload?
- Can the deployment complete successfully?
- Will the application meet latency objectives?
- Will the application meet error-rate objectives?
- Are dependencies likely to be affected?
- Is the available evidence sufficiently recent?
- Does the evidence correspond to the exact proposed configuration?

### Illustrative output

| Candidate | Placement | Rollout | Latency | Errors | Decision |
|---|---|---|---|---|---|
| A | Pass | Pass | Pass | Pass | Supported |
| B | Pass | Pass | Unknown | Unknown | Conditional |
| C | Pass | Unknown | Unknown | Unknown | Inconclusive |
| D | Fail | — | — | — | Rejected |

CloudProof may then recommend collecting performance evidence for Candidate B because it could offer a better resource configuration while remaining operationally acceptable.

The system should explain precisely why that evidence matters and what result would change its recommendation.

These numbers are illustrative and do not represent measured CloudProof results.

---

## 5. What Makes This Project Interesting

The most important research question is:

> Can an infrastructure decision system intelligently determine which evidence to collect next, given that different verification actions have different costs, uncertainties and effects on the final recommendation?

Most optimization approaches focus primarily on finding a promising configuration.

CloudProof also investigates the cost and effectiveness of establishing whether that configuration deserves to be recommended.

### Example verification actions

| Verification action | Relative cost | Information gained |
|---|---|---|
| Configuration validation | Very low | Structural correctness |
| Kubernetes placement analysis | Low | Scheduling feasibility |
| Historical telemetry analysis | Low | Demand patterns |
| Dependency analysis | Low to moderate | Potential impact |
| Deployment simulation | Moderate | Rollout behavior |
| Workload replay | Moderate to high | Behavioral estimates |
| Staging experiment | High | Empirical performance |
| Controlled production canary | Very high | Real-world behavior |

A verification system should avoid expensive experiments when cheaper observations can already eliminate an unsuitable candidate.

It should also avoid spending its entire budget resolving uncertainties that have little effect on the final decision.

---

## 6. Proposed System Architecture

```mermaid
flowchart TD
    A[Infrastructure Sources] --> B[Collection and Normalization]
    B --> C[Infrastructure Snapshot]
    C --> D[Dependency and Resource Graph]
    D --> E[Candidate Generation]
    E --> F[Constraint Evaluation]
    F --> G[Evidence Intelligence]
    G --> H[Verification Planner]
    H --> I[Authorized Verification Actions]
    I --> J[Evidence Store]
    J --> G
    G --> K[Decision Engine]
    K --> L[Engineer Review]
    L --> M[Approved Deployment Workflow]
    M --> N[Outcome Observation]
    N --> J
```

This diagram represents the target architecture. Several execution and integration components remain future work.

### 6.1 Infrastructure Collection

Collect and normalize relevant infrastructure information.

Potential sources include:

- Kubernetes API
- Prometheus
- Grafana
- OpenTelemetry
- Terraform
- Helm
- Argo CD
- AWS
- Azure
- Google Cloud
- Cloud billing exports

The system should support multiple organizations and infrastructure configurations without requiring organization-specific application rewrites.

### 6.2 Infrastructure Snapshot

Create a versioned representation of the infrastructure at a specific point in time.

A snapshot may include:

- Nodes
- Allocatable resources
- Running workloads
- Deployments
- StatefulSets
- Pods
- ReplicaSets
- Services
- Resource quotas
- Scheduling constraints
- Resource requests and limits
- Historical utilization
- Application performance
- Dependency relationships

Every snapshot should retain its collection time, source, visibility limitations and integrity information.

### 6.3 Infrastructure Dependency Graph

Represent infrastructure as a graph of connected entities.

Example relationships include:

```text
Customer Request
    |
API Gateway
    |
Checkout Service
    |---- Payments Service
    |---- Inventory Service
    |---- Authentication Service
    |
Database
    |
Persistent Storage
```

The graph supports questions such as:

- Which services depend on this workload?
- Which workloads share a constrained resource?
- Which downstream systems could experience additional load?
- Which dependencies may amplify a failure?
- Which components require verification after a change?

The graph should distinguish directly observed relationships from inferred relationships.

### 6.4 Candidate Generation

Generate bounded infrastructure alternatives based on observed conditions and permitted changes.

Potential optimization dimensions include:

- CPU requests and limits
- Memory requests and limits
- Replica counts
- Autoscaling parameters
- Node pool sizes
- Instance types
- Workload placement
- Deployment strategies
- Resource quotas
- Availability configurations

Candidate generation must respect organization-defined constraints.

### 6.5 Constraint Evaluation

Evaluate candidate feasibility against infrastructure and operational constraints.

Examples include:

- Available CPU and memory
- Scheduling feasibility
- Node affinity
- Anti-affinity
- Taints and tolerations
- Resource quotas
- Pod disruption budgets
- Topology constraints
- Deployment surge requirements
- Service-level objectives
- Organization-specific policies

Unsupported constraints must be reported explicitly.

### 6.6 Evidence Intelligence

Maintain evidence associated with each candidate.

Evidence may include:

- Infrastructure observations
- Historical measurements
- Simulations
- Replay results
- Staging measurements
- Deployment outcomes
- Independent observations
- Failure witnesses

Each evidence record should capture:

- Source
- Timestamp
- Infrastructure identity
- Candidate identity
- Measurement conditions
- Validity period
- Statistical assumptions
- Integrity information
- Known limitations

### 6.7 Verification Planner

Determine which evidence should be collected next.

The planner should consider:

- Remaining verification budget
- Estimated probe duration
- Infrastructure cost
- Current uncertainty
- Probability of changing the decision
- Expected benefit
- Risk of the proposed change
- Evidence expiration
- Dependencies between verification actions
- Opportunities to share observations across candidates

### 6.8 Decision Engine

Produce an evidence-backed recommendation.

The recommendation should include:

- Proposed configuration
- Expected benefit
- Individual objective verdicts
- Supporting observations
- Missing evidence
- Known risks
- Remaining uncertainty
- Recommended next action
- Evidence expiration
- Rollback considerations

### 6.9 Outcome Observation

Eventually, the system should compare predictions with actual deployment outcomes.

This would allow CloudProof to identify:

- Incorrect predictions
- Underestimated risks
- Unreliable evidence sources
- Workload-specific behavior
- Environmental changes
- Systematic modeling errors

Production outcome learning remains a future capability requiring careful validation and governance.

---

## 7. Formal Research Problem

Let:

- S represent the current infrastructure state.
- X represent the set of candidate changes.
- E represent available evidence.
- B represent the verification budget.
- P represent possible verification probes.
- U(x) represent the utility of candidate x.
- C(p) represent the cost of probe p.
- G(x) represent operational constraints.

The objective is to identify a high-utility candidate that satisfies the required operational constraints while minimizing unnecessary verification expenditure.

A conceptual formulation is:

```text
Maximize:

    Expected infrastructure benefit
    - Expected operational risk
    - Verification expenditure

Subject to:

    Scheduling constraints
    Resource constraints
    Reliability requirements
    Application SLOs
    Organizational policies
    Verification budget
```

The planner operates sequentially.

```text
Observe infrastructure
        ↓
Generate candidates
        ↓
Evaluate available evidence
        ↓
Identify decision-relevant uncertainty
        ↓
Select verification probe
        ↓
Observe result
        ↓
Update candidate assessments
        ↓
Recommend, reject, continue or abstain
```

An important research direction is estimating the value of information.

Conceptually:

    Value(p) =
        Expected improvement in decision quality
        divided by
        Expected cost of collecting evidence

The improvement should be evaluated against the final decision, including the value of retaining a supported fallback candidate.

A reliable estimator for this objective has not yet been demonstrated.

---

## 8. Current Implementation

The full local prototype includes an integrated application and research codebase. This section describes that build. The public review branch exposes a narrower synthetic walkthrough described in section 21.

### 8.1 Implemented product capabilities

| Capability | Current status |
|---|---|
| Interactive infrastructure dashboard | Implemented |
| Infrastructure resource visualization | Implemented |
| Infrastructure dependency graph | Implemented |
| Historical deployment replay | Implemented |
| CPU optimization candidates | Implemented |
| Candidate comparison | Implemented |
| Placement evaluation | Implemented within supported model |
| Rollout evaluation | Implemented within supported model |
| Independent objective verdicts | Implemented |
| Evidence provenance tracking | Implemented |
| Decision integrity checks | Implemented |
| Historical outcome reconciliation | Implemented |
| Advisory configuration export | Implemented |
| Kubernetes inventory import | Implemented |
| Prometheus range-query import | Implemented |
| Company-specific offline input conversion | Implemented |
| Shared verification planning | Implemented |
| Placement failure explanations | Implemented |
| Evidence collection handoffs | Implemented |
| Evidence expiry recovery | Implemented |
| Redacted change briefs | Implemented |
| Isolated presentation environment | Implemented |

### 8.2 Current technology

The existing system primarily uses:

- Node.js
- JavaScript
- HTML and CSS
- Browser-based visualizations
- Python research and statistical tooling
- Kubernetes integration components
- JSON-based evidence contracts
- Content-addressed artifacts
- Automated regression and browser testing

The architecture has evolved from an underlying distributed systems research project that also contains a Raft implementation, deterministic simulation and infrastructure experimentation tooling.

CloudProof is the infrastructure decision intelligence product built on top of that broader engineering and research experience.

---

## 9. Differentiating Features Already Developed

### 9.1 Decision Fragility Report

Investigates how sensitive a recommendation is to individual pieces of evidence.

Questions include:

- What happens if a measurement is removed?
- Which observation supports this verdict?
- Does the recommendation depend on a single successful test?
- What is the smallest evidence set supporting a conclusion?
- Which objective becomes unresolved first?

This helps engineers understand whether a recommendation is robust or fragile.

### 9.2 Evidence Expiry Rehearsal

Infrastructure observations become stale.

CloudProof can explore how verdicts change as evidence crosses its validity boundary.

For example:

```text
Current state:
Placement       PASS
Rollout         PASS
Latency         PASS

After inventory expiry:
Placement       INCONCLUSIVE
Rollout         INCONCLUSIVE
Latency         PASS
```

The objective is to prevent old observations from silently supporting a current recommendation.

The application also supports rechecking a saved comparison after expiry while preserving candidate selections and showing changed verdicts.

### 9.3 Minimum Reader Preview

Organizations are often reluctant to grant infrastructure tools broad permissions.

CloudProof can preview the minimum observations and read permissions required to answer a particular infrastructure question.

The operator can examine what becomes unavailable when certain permissions are denied.

This supports least-privilege adoption.

### 9.4 Two-Reader Reconciliation

Two independent infrastructure observations may disagree because of:

- Collection timing
- Concurrent deployments
- Different permissions
- Visibility limitations
- Resource-version changes
- Collection failures

CloudProof compares retained observations and identifies discrepancies.

It distinguishes evidence of actual changes from unresolved differences and incomplete visibility.

### 9.5 Probe Cost Ledger

Tracks verification costs and the relationship between planned and observed verification behavior.

The system distinguishes:

- Estimated costs
- Replay accounting
- Recorded elapsed measurements
- Budget overruns
- Missing cost information
- Inconclusive attempts

This is important for evaluating whether an evidence acquisition strategy provides measurable economic or operational benefit.

### 9.6 Shared Probe Planning

Multiple candidate changes may require the same infrastructure observation.

Instead of collecting identical information repeatedly, CloudProof can consolidate compatible inventory requests.

Example:

```text
Candidate A:
    Inventory refresh
    Rollout replay
    Latency verification

Candidate B:
    Inventory refresh
    Rollout replay
    Latency verification

Candidate C:
    Inventory refresh
    Rollout replay
    Latency verification
```

The planner can consolidate the inventory collection while keeping candidate-specific verification independent.

```text
Original requests:     9
Planned tasks:         7
Duplicate requests:    2
Shared reads:          1
```

This behavior has been demonstrated using synthetic software acceptance inputs.

Actual elapsed-time savings remain unmeasured.

### 9.7 Placement Failure Explanation

When a candidate cannot be scheduled, the system attempts to explain the specific limiting constraint.

For example:

- Insufficient allocatable CPU
- Insufficient available memory
- Cordoned nodes
- Missing reservation visibility
- Unsupported scheduling requirements
- Quota admission requirements

The system can perform controlled modeling exercises that remove one modeled restriction at a time to help identify the cause.

These exercises do not modify infrastructure.

### 9.8 Evidence Collection Handoff

CloudProof can generate a structured request describing the evidence another engineer must collect.

The request binds the measurement to:

- Exact candidate configuration
- Workload identity
- Infrastructure snapshot
- Image identity
- Service-level objectives
- Load profile
- Measurement requirements

The returned evidence can be checked against the original request.

This is designed to prevent unrelated experiments from accidentally supporting a recommendation.

### 9.9 Rendered Change and Rollback Review

The system can compare rendered deployment configurations with the proposed change.

It can identify:

- Unexpected configuration differences
- Baseline drift
- Wrong deployment targets
- Additional application changes
- Changes outside the reviewed resource edits
- Potential rollback conflicts
- Previously applied fixes that a rollback could remove

### 9.10 Human-Readable Change Briefs

CloudProof produces a review document suitable for engineering discussions and change tickets.

The brief includes:

- Baseline configuration
- Proposed configurations
- Resource differences
- Objective verdicts
- Evidence gaps
- Verification tasks
- Expiration information
- Integrity references

A second reviewer can verify that the Markdown brief and accompanying JSON plan correspond to each other.

Digest verification establishes consistency. It does not authenticate the author or collector.

---

## 10. Current Company Integration Workflow

CloudProof currently supports an offline onboarding workflow using authorized infrastructure exports.

A company can provide:

- Kubernetes Deployment lists
- ReplicaSet lists
- Pod lists
- Optional Node observations
- Optional resource quotas
- Prometheus CPU range-query responses
- Explicit workload and environment mappings
- Collection timestamps

The workflow is:

```text
Company infrastructure exports
            ↓
Offline conversion and validation
            ↓
Normalized infrastructure package
            ↓
Import readiness check
            ↓
Workload and telemetry mapping
            ↓
Candidate generation
            ↓
Verification planning
            ↓
Evidence-backed review
```

The application checks for malformed inputs, identity mismatches, incomplete telemetry mapping and several categories of sensitive data.

The current adapter focuses on a selected Kubernetes Deployment and namespace.

It deliberately withholds conclusions about global cluster placement when the supplied observations cannot establish competing resource reservations.

The product still needs broader infrastructure adapters and validation against independently operated environments.

---

## 11. Research Work Already Conducted

### P06 — Budgeted Decision-Guided Evidence Acquisition

The research explored whether a proposed evidence acquisition policy could make better verification decisions under constrained budgets.

The approach, referred to internally as B5, was compared against alternative strategies.

The study included approaches such as:

- Bisection
- Gaussian process optimization
- Cost-oriented verification strategies
- Alternative evidence acquisition policies
- The proposed B5 strategy

### Recorded Stage A result

At the tight 1.029-second replay budget, three of the seven tested policy variants had the following results.

| Policy | Supported decisions |
|---|---:|
| B5 | 5/8 |
| Bisection | 5/8 |
| Constrained Gaussian-process-inspired policy | 6/8 |

The primary improvement hypothesis was not met.

The Gaussian process approach retained a supported fallback in a case where B5 abstained after allocating its verification budget differently.

The observed trace identified differences in probe selection and fallback preservation.

The underlying causes related to value-of-information estimation, cost calibration and host timing require further controlled investigation.

The research evidence has been preserved.

### Important distinction

Stage A used 112 controlled sessions across four designed workload families, two held-out seeds per family, seven policy variants and two budgets. The recorded costs reflect local fixture processing and replay, including planning and persistence overhead. The additional supported fallback in the tight-budget case retained the baseline configuration. It did not establish a CPU reduction.

It does not establish that CloudProof's proposed acquisition policy is superior under independently measured real-world verification costs.

### Planned Stage B

A separate Linux validation runner has been prepared for experiments involving:

- Independent workload families
- Heterogeneous verification probes
- Actual elapsed probe measurements
- Repeated near-SLO observations
- Background resource contention monitoring
- Independent policy sessions
- Controlled resource isolation
- Evidence integrity checks

A qualifying independent Linux environment has not yet been available for completing this validation.

No independent Stage B performance claim is being made.

---

## 12. Current Validation Status

The full local development build recorded the following results.

- 817 passing Node.js tests
- 71 passing Python tests
- One platform-specific skipped test
- Desktop browser acceptance
- Mobile browser acceptance
- Offline pitch workflow acceptance
- Synthetic company import conversion
- Evidence integrity checks
- Candidate comparison and recovery checks

The protected research corpus remained unchanged.

An end-to-end synthetic rehearsal successfully converted Kubernetes and Prometheus inputs, imported them through the application, generated three candidates, produced a shared verification plan and verified the exported review documents.

### What these tests establish

- Implemented software behavior works for tested cases.
- Evidence identity checks operate under tested conditions.
- The application supports an end-to-end offline review workflow.
- Several failure conditions produce explicit uncertainty or refusal.
- Research artifacts have been preserved.

### What these tests do not establish

- Production readiness.
- Generalized prediction accuracy.
- Independent Kubernetes conformance.
- Real-world financial savings.
- Superior optimization performance.
- Enterprise security certification.
- Safe autonomous deployment.
- Successful deployment at customer organizations.

An attempted local Kubernetes conformance exercise was previously stopped before workload validation because of environmental resource constraints.

The independent live cases remain outstanding.

---

## 13. Existing Research and Competitive Landscape

The following work and product categories are relevant to CloudProof.

### Research areas

| Research area | Relevance |
|---|---|
| CherryPick | Cloud configuration optimization |
| Constrained Bayesian optimization | Search under operational constraints |
| Thresholding bandits | Efficient identification around decision boundaries |
| Sequential statistical testing | Evidence-based stopping decisions |
| Automated canary analysis | Deployment performance verification |
| Autopilot | Large-scale resource management |
| FIRM | Microservice resource management and SLOs |
| Autothrottle | Adaptive resource control |
| Graph-based change modeling | Dependency and impact analysis |
| Digital twins | Modeling system behavior before intervention |
| Value of information | Choosing useful observations |
| Causal inference | Understanding intervention effects |

### Commercial categories

Potentially relevant products include:

- Datadog
- Dynatrace
- New Relic
- Grafana
- Kubecost
- CAST AI
- StormForge
- IBM Turbonomic
- Harness
- Argo Rollouts
- Keptn
- Cloud-provider optimization services

CloudProof needs an independent and current competitive analysis to determine the degree of overlap.

The intended differentiation is the combination of:

1. Infrastructure-specific candidate generation.
2. Explicit evidence requirements.
3. Decision-guided verification planning.
4. Uncertainty-aware recommendations.
5. Evidence integrity and expiration.
6. Reproducible decision explanations.
7. Controlled abstention when evidence is insufficient.

Whether this combination constitutes a defensible product advantage or publishable research contribution remains an open question.

---

## 14. Major Future Opportunities

The following are proposed directions, not completed capabilities.

### 14.1 Continuous Infrastructure Digital Twin

Maintain a continuously updated representation of infrastructure and its behavior.

A useful digital twin would incorporate:

- Workload demand
- Resource contention
- Queueing behavior
- Service dependencies
- Autoscaling dynamics
- Scheduling constraints
- Failure propagation
- Deployment behavior

The challenge is establishing which predictions are reliable enough to influence operational decisions.

### 14.2 Infrastructure Change Pull Request Reviewer

Integrate CloudProof into GitHub and GitLab workflows.

When an engineer submits a Terraform, Helm or Kubernetes change, automatically produce a review.

Example:

    Change: Reduce checkout CPU request from 1000m to 500m.

    Estimated reservation reduction: 5 CPU cores.

    Placement: Supported by current inventory.
    Rollout: Additional verification required.
    Latency: Insufficient evidence.
    Error rate: Insufficient evidence.

    Affected dependencies: 4.
    Recommended next action: Controlled workload replay.

    Current recommendation: Hold pending verification.

This could become a practical initial commercial product.

### 14.3 Adaptive Evidence Acquisition

Develop a stronger verification policy that estimates:

- Decision sensitivity
- Probability of eliminating a candidate
- Probability of establishing support
- Expected probe cost
- Expected value of retaining fallback configurations
- Opportunity cost of additional verification
- Evidence reuse potential

The algorithm should be tested prospectively against competitive baselines using frozen protocols.

### 14.4 Counterfactual Incident Prevention

Use historical incidents to examine questions such as:

- Would a proposed configuration have worsened a previous incident?
- Would it have exhausted resources during an earlier traffic peak?
- Which historical failures are relevant to this change?
- Under what conditions would this recommendation become unsafe?

Historical correlation alone must not be treated as causal proof.

### 14.5 Infrastructure Decision Memory

Create a structured organizational memory containing:

- Previous infrastructure changes
- Engineering reasoning
- Supporting evidence
- Predictions
- Actual outcomes
- Failed assumptions
- Incident associations
- Rollback results

Over time, this could help an organization understand which types of changes and evidence have historically been reliable.

### 14.6 Change Interaction Analysis

Most infrastructure changes are reviewed individually.

In reality, multiple changes can interact.

For example:

- Team A reduces service CPU requests.
- Team B reduces node pool capacity.
- Team C increases deployment concurrency.

Each change might appear acceptable when evaluated separately.

The combination could create an unsafe operating condition.

CloudProof could evaluate pending changes jointly and identify interactions, overlapping assumptions and shared resource constraints.

### 14.7 Evidence Contamination Detection

Identify situations where multiple observations appear independent but actually share the same underlying source or failure mode.

Examples include:

- Repeated samples from the same correlated workload period.
- Two dashboards derived from the same telemetry source.
- Measurements collected during an unrelated incident.
- Experiments affected by shared infrastructure contention.
- Evidence generated using mismatched application versions.

This would help prevent false confidence.

### 14.8 Evidence-Aware Infrastructure Change Scheduling

Determine when a proposed change should be attempted based on:

- Current system conditions
- Upcoming traffic peaks
- Pending deployments
- Remaining evidence validity
- Available rollback capacity
- Error budgets
- Verification resources
- Dependent service maintenance windows

The system could recommend a safer verification or deployment window.

### 14.9 Financial Decision Intelligence

Translate infrastructure recommendations into realistic economic outcomes.

Distinguish between:

- Reduced resource requests
- Reduced actual usage
- Increased scheduling density
- Removable node capacity
- Reduced cloud expenditure
- Reserved-instance commitments
- Migration costs
- Verification costs
- Expected incident risk

A reduction in requested CPU does not automatically translate into a lower cloud bill.

The financial model must account for actual infrastructure procurement and billing constraints.

### 14.10 Natural Language Infrastructure Investigation

Allow engineers to ask questions such as:

> Can we reduce our Kubernetes expenditure by 20% without violating the checkout service's latency objective?

An AI-assisted interface could translate the question into:

- A scoped infrastructure query
- Candidate changes
- Operational constraints
- Required evidence
- Verification actions
- A reviewable recommendation

The underlying calculations and evidence should remain accessible and independently verifiable.

### 14.11 Policy-Based Organizational Governance

Allow organizations to define rules such as:

- Never recommend a change with incomplete production visibility.
- Require independent verification for critical services.
- Require repeated observations near an SLO threshold.
- Require rollback evidence for high-risk changes.
- Reject recommendations with expired evidence.
- Require human approval above a specified risk threshold.

### 14.12 Verification Budget Allocation Across Teams

Treat organizational verification capacity as a shared resource.

Given hundreds of pending infrastructure changes, determine which experiments should be performed first.

The system could consider:

- Expected business benefit
- Service criticality
- Verification expense
- Incident exposure
- Shared evidence opportunities
- Engineering deadlines
- Available test infrastructure

This extends the research problem from individual configuration optimization to organization-wide decision planning.

---

## 15. Proposed Enterprise Architecture

A future enterprise deployment could follow this structure.

```mermaid
flowchart LR
    subgraph Customer Environment
        A[Kubernetes]
        B[Prometheus]
        C[OpenTelemetry]
        D[Git and Deployment Systems]
        E[Read-Only CloudProof Agent]
        A --> E
        B --> E
        C --> E
        D --> E
    end

    subgraph CloudProof Decision Platform
        F[Evidence Ingestion]
        G[Infrastructure Graph]
        H[Optimization Engine]
        I[Verification Planner]
        J[Decision Store]
        K[Policy Engine]
        L[Review Dashboard]
    end

    E --> F
    F --> G
    G --> H
    H --> I
    I --> J
    J --> K
    K --> L
```

Potential deployment models:

- Fully self-hosted
- Customer-managed private cloud
- SaaS with a customer-side collection agent
- Air-gapped enterprise installation
- Offline assessment tool

The most appropriate initial model requires customer discovery.

---

## 16. Security and Trust Requirements

Enterprise adoption will require substantial work in:

- Least-privilege collection
- Read-only access by default
- Credential isolation
- Role-based access control
- Single sign-on
- Tenant isolation
- Encryption
- Secret detection
- Data retention controls
- Audit logging
- Evidence authenticity
- Signed verification receipts
- Source provenance
- Customer-controlled data residency
- Human approval workflows
- Protection against manipulated infrastructure inputs

The current offline product already incorporates several conservative controls.

However, a production-grade enterprise security architecture remains unfinished.

---

## 17. Potential Target Customers

### Primary customers

- Platform engineering teams
- Site reliability engineering teams
- DevOps teams
- Kubernetes infrastructure teams
- Cloud architecture teams
- FinOps teams

### Potential industries

- SaaS companies
- Financial technology
- E-commerce
- Enterprise software
- Telecommunications
- Healthcare infrastructure
- Managed cloud service providers

Organizations with significant cloud expenditure, frequent infrastructure changes and strict reliability objectives may have a particularly strong reason to review resource changes carefully. Whether they would adopt a separate tool for this work is an open question.

### A first customer to learn from

Start with a platform team that reviews Kubernetes CPU changes regularly and can describe a recent decision that stalled. Look for a service owner who knows the workload, an SRE who can explain the failure budget and a reviewer who can describe the evidence they actually required. One team may cover all three roles.

An especially useful case is a change the team **decided against**. Ask what stopped it. If the answer was a missing observation, CloudProof might have helped. If the answer was a release freeze or a commercial commitment, better probe planning alone would have changed little.

The adoption hypothesis is that a team will reuse a short, auditable review if it reduces rework without asking for broad access. The strongest early signal would be a request to use it on a second change.

---

## 18. The first product decision to test

**Would an engineer attach this review to an actual change request?**

For the first pilot, limit the scope to one Kubernetes Deployment and a proposed change to CPU requests or limits. Give the engineer a one-page change brief. It should identify the exact change, distinguish observed facts from model predictions, show unresolved objectives and name the next observation that could move the decision.

Here is how that distinction matters in the payments example from section 4. Suppose the team has a defensible fallback in A and is considering whether to spend its remaining budget on B.

| Question | Candidate A | Candidate B |
|---|---:|---:|
| CPU request across ten replicas | 9 cores | 7.5 cores |
| Reduction from the current 10 cores | 1 core | 2.5 cores |
| Additional reduction relative to A | — | 1.5 cores |
| Application evidence in the illustration | Supported for the tested conditions | Missing |

The decision is whether to spend more verification time to investigate an additional **1.5 cores of requested CPU**. Ask the team whether that difference could affect a scheduling decision, release capacity or avoid a node purchase. The answer may be no. If so, the next staging run may be a poor use of the budget.

If the difference matters, first resolve unsupported scheduling or rollout assumptions. Then request repeated measurements of B under the agreed image, load profile and service objectives. Record what would count as a failure before collecting results. Preserve A only while its own evidence remains applicable. If both alternatives lose support, the defensible recommendation may be to leave the current configuration unchanged.

This is a worked decision example. The public demo uses a smaller, separate synthetic workload.

---

## 19. Proposed pilot and decision criteria

### Step 1 — Reconstruct a past decision

Choose one accepted change and one rejected or deferred change. Remove the final outcome from the initial review materials. Reconstruct only the information available when the decision was made. Record any missing history instead of filling it in from later observations.

Have the normal reviewer write down the decision, uncertainty and next requested evidence. Have a second engineer review the same inputs with CloudProof before the two compare notes. For later cases, rotate the reviewers to reduce the effect of individual experience.

### Step 2 — Observe a prospective review

For one upcoming change, let the organization follow its normal process. Run CloudProof alongside it with authorized exports. CloudProof has no approval or deployment authority. Record both recommendations before revealing either to the other reviewer.

A disagreement is worth investigating even if the rollout later succeeds. A successful outcome under one traffic pattern cannot establish that an unsupported assumption was sound. Likewise, an abstention may be appropriate when the reference evidence is incomplete.

### Step 3 — Decide whether to continue

| Measure | How to record it | What would change our direction |
|---|---|---|
| Incorrect support | Count recommendations contradicted by independent evidence. Keep unknown reference outcomes separate. | Pause the affected recommendation type and reproduce the failure before continuing. |
| Useful abstention | Ask whether the missing evidence was necessary, obtainable and specific enough to request. | If reviewers cannot act on the explanation, improve the evidence request first. |
| Review effort | Record preparation, analysis, follow-up and waiting time separately for each workflow. | If preparing exports consumes the benefit, simplify input mapping before adding features. |
| Verification cost | Compare measured time and effort for equivalent checks. Include failed attempts, resets and contention. | Fewer planned tasks alone cannot justify a savings claim. |
| Reproducibility | Ask another reviewer to identify the same manifest, evidence gaps, deadline and next step from the brief. | If the second reviewer needs the original author, revise the brief. |
| Adoption | Ask the team to choose a second real case and name the person responsible for it. | A positive demo reaction without a follow-up case is weak evidence of demand. |

Agree on tolerances and stopping conditions with the team before the prospective pilot. A pilot this small can expose workflow problems. It cannot estimate a production failure rate or prove that an acquisition policy is superior.

### Independent research track

Keep the product pilot separate from the P06 experiment. The product pilot asks whether engineers can reach a more defensible review. P06 asks whether the policy chooses better observations under a fixed budget.

Before a full independent comparison, calibrate actual elapsed placement, replay and staging costs on at least two workload families in an isolated Linux environment. Monitor background contention, repeat near-threshold measurements and retain timeouts and failed resets. Freeze any protocol changes before evaluating held-out cases. Compare the policies under the same information and accounting rules, including the option to abstain.

---

## 20. What to build next

| Priority | Proposed work | Evidence required to move forward |
|---|---|---|
| First | Establish the boundaries of placement and rollout predictions. | Compare the model against independently observed behavior in an authorized disposable environment. Explain every mismatch and withhold unsupported conclusions. |
| Second | Make the existing change brief useful in the team's review process. | Two engineers can independently explain a decision from the same brief. The team identifies where it should appear in its workflow. |
| Third | Test the value of collecting additional evidence. | Independent measurements support a fair comparison against simple policies. Report losses and abstentions as well as successes. |
| Later | Add continuous collection, broader workload types and financial modeling. | A pilot identifies a recurring decision that the narrower workflow cannot resolve and a customer can supply the necessary data safely. |

The main risk is spending months expanding infrastructure coverage before finding a review that engineers want to repeat. The counter-risk is making a narrow demo look more reliable than the underlying model. The pilot needs to test both.

---

## 21. How to inspect the public review build

This branch contains selected implementation source and a separate synthetic walkthrough. It excludes private research archives, original machine logs and the retained checkout dataset. The complete local prototype described in sections 8–12 has additional capabilities. **The public walkthrough cannot reproduce the historical study, verify a real cluster or accept a company inventory through its web interface.** Its tests exercise the offline converter separately.

### Run locally

Use Node.js 22 or newer. The walkthrough uses built-in Node.js modules. No cluster, credentials or dependency installation is required.

```sh
git clone --branch consultation/cloudproof-review --single-branch https://github.com/RaghhavMalani/CloudProof.git
cd CloudProof
npm test
npm run review
```

Open the loopback URL printed by the command. The port is assigned at startup. Stop the local process with Ctrl+C.

| Try this | Expected result | Question to ask |
|---|---|---|
| **Partial** | Two alternatives make six requests. One shared read reduces the plan to five tasks. Placement remains inconclusive. | What information would let your team account for competing reservations? |
| **Complete** | The two candidates still require separate staging checks. | Which parts of the load profile must match before results are comparable? |
| **Capacity shortfall → Explain placement** | The eligible node is 200m short. A different node is cordoned. Both candidates are rejected. | Does the explanation distinguish a modeled trial from a change to the cluster? |
| **Preview handoff** and **Change brief** | Inspect a proposed evidence request and the Markdown and JSON review pair. | Could another engineer run the right check without asking the author for clarification? |

The public check passed five automated tests. A separate Chrome walkthrough exercised the three cases, placement explanation, handoff preview, change brief and mobile layout. Section 12 reports the larger local regression suite. The two counts refer to different builds.

### Commits to review

| Start here | What to inspect |
|---|---|
| [`a0e3877d`](https://github.com/RaghhavMalani/CloudProof/commit/a0e3877dce14035b9ed676a15463a36e80bbf9b3) · [Synthetic walkthrough](tools/consultation.js) | The local server exposes three fixed cases. [Tests](tools/consultation.test.js) check the totals, advisory flags and rejection of unknown routes and writes. |
| [`d823addb`](https://github.com/RaghhavMalani/CloudProof/commit/d823addb1a265083f964362239e0918be5442d2e) · [Decision engine](packages/cloudproof-decision/service.js) | Trace a candidate through [evaluation](packages/cloudproof-decision/evaluator.js), [shared planning](packages/cloudproof-decision/shared-plan.js) and [evidence handoff](packages/cloudproof-decision/handoff.js). Look for accidental reuse across incompatible scopes. |
| [`f20c4119`](https://github.com/RaghhavMalani/CloudProof/commit/f20c41197866634a8fafd342faf058224cf6da9d) · [Review interface](apps/platform/shared-plan.js) | Inspect expiry handling, [change briefs](apps/platform/change-brief.js), [company file conversion](tools/cloudproof-company-import.js) and [synthetic import checks](tools/cloudproof-decision-company-import.test.js). |

These are public review commits grouped by purpose. They have different identifiers from the development history. The review branch is separate from main.

---

## 22. Questions for the independent reviewer

If you have only ten minutes, answer the first three questions.

1. **Where would this have changed a decision?** Pick the last resource change you reviewed. What did you actually need to know before proceeding?
2. **Where could the tool give false confidence?** Describe one realistic counterexample, the verdict you expect and the observation that would expose the mistake.
3. **What should we remove?** Identify a report, input or step that costs more effort than it saves.
4. **Who would own the workflow?** Would a service owner, platform team or SRE have the authority and incentive to use it? Where would the result belong?
5. **What access is realistic?** If cluster-wide pod visibility is unavailable, could a trusted internal collector supply a scoped capacity summary? What would it have to prove?
6. **What is the best comparison?** Which existing tool, internal script or manual review would you use as the baseline? What does it already do better?
7. **How should the planner spend scarce time?** When would you secure one supported fallback first? When would you risk spending the remaining budget on a larger potential improvement?
8. **What would justify a pilot?** Give one acceptance condition, one stop condition and one outcome that would persuade you to use the tool again.

### Suggested response format

```text
Role and type of system reviewed
A recent change, anonymized
How the decision is made today
One point where CloudProof could help
One incorrect or misleading conclusion it could reach
The evidence needed to catch that mistake
One feature to remove or defer
The smallest pilot worth running
What would make us continue or stop
```

Please use anonymized examples. Keep private manifests, customer identifiers, credentials, kubeconfigs and raw telemetry out of public feedback.

---

## 23. The question we want to settle

**Can CloudProof help an engineer decide what to verify next, while making it easier for a second engineer to challenge the recommendation?**

A valuable answer might be a supported change, a well-explained rejection or a specific reason to wait. The project earns trust when the reviewer can see which observation made the difference and what new evidence would change the conclusion.
