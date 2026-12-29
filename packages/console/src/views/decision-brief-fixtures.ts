/** Decision-brief fixtures generated from the Flow brief templates and the plain-text renderer.
 * Structured objects match payload.brief. Text is the stored hold summary.
 * Names, repositories and amounts are generic examples.
 */
export const FEATURE_BRIEF = {
  "title": "Plan this request: 'Reporting helper for the fleet'?",
  "decision": "Should the architect draft a plan for this request?",
  "why_now": "The request is too big to build as one story, so it only moves if you say yes. Otherwise it sits.",
  "facts": [
    "The request is called 'Reporting helper for the fleet'.",
    "Triage rated it a feature of XL size (scope cross-repo, effort weeks, risk high)."
  ],
  "options": [
    {
      "name": "Accept and plan it",
      "what_it_means": "The architect writes a plan for it, which goes through plan review and then to you for a budget.",
      "people": "You are asked once more later, to approve the plan's budget. Nothing is built before that.",
      "time": "A planning step comes first, so building starts later than if it were a single story.",
      "cost": "A small planning cost now. The build cost is decided later, when you set the budget.",
      "risk": "Low. The plan is reviewed before any build money is spent.",
      "product": "The request is on its way to being built."
    },
    {
      "name": "Reject and close it",
      "what_it_means": "The request is closed with your reason.",
      "people": "Your reason is written on the request, which is closed as not planned.",
      "time": "Done now.",
      "cost": "No spend.",
      "risk": "A real need may go unmet if the request was worth doing.",
      "product": "The product stays as it is."
    }
  ],
  "recommendation": {
    "option": "Accept and plan it",
    "because": "triage found real work that is too big for one story, and planning only costs a little before you see a budget.",
    "wrong_if": "you do not want this built at all, or not in this form."
  },
  "reply": [
    {
      "option": "Accept and plan it",
      "say": "tell your AI assistant you want 'Accept and plan it'."
    },
    {
      "option": "Reject and close it",
      "say": "tell your AI assistant you want 'Reject and close it', and give your reason."
    }
  ],
  "next_steps": "If you accept, the architect drafts the plan. If you reject, I close the request with your reason.",
  "refs": []
} as const;

export const FEATURE_TEXT = "THE DECISION: Should the architect draft a plan for this request?\n\nWHY NOW: The request is too big to build as one story, so it only moves if you say yes. Otherwise it sits.\n\nKnown: The request is called 'Reporting helper for the fleet'.\nKnown: Triage rated it a feature of XL size (scope cross-repo, effort weeks, risk high).\n\nYOUR OPTIONS\n* Accept and plan it (recommended): The architect writes a plan for it, which goes through plan review and then to you for a budget.\n    People: You are asked once more later, to approve the plan's budget. Nothing is built before that.\n    Time: A planning step comes first, so building starts later than if it were a single story.\n    Cost: A small planning cost now. The build cost is decided later, when you set the budget.\n    Risk: Low. The plan is reviewed before any build money is spent.\n    Product: The request is on its way to being built.\n* Reject and close it: The request is closed with your reason.\n    People: Your reason is written on the request, which is closed as not planned.\n    Time: Done now.\n    Cost: No spend.\n    Risk: A real need may go unmet if the request was worth doing.\n    Product: The product stays as it is.\n\nMY RECOMMENDATION: Accept and plan it, because triage found real work that is too big for one story, and planning only costs a little before you see a budget.\nThis would be wrong if: you do not want this built at all, or not in this form.\n\nWHAT I NEED FROM YOU:\nTell your AI assistant which option you want, by its plain name (if you say no, give your reason). Your AI assistant records the decision for you.\n- To choose Accept and plan it: tell your AI assistant you want 'Accept and plan it'.\n- To choose Reject and close it: tell your AI assistant you want 'Reject and close it', and give your reason.\nWhat happens next: If you accept, the architect drafts the plan. If you reject, I close the request with your reason.";

export const PLAN_BUDGET_BRIEF = {
  "title": "Approve a spending cap to build the plan 'Add reporting helper'?",
  "decision": "Should the fleet start building this plan, within a spending cap you set?",
  "why_now": "The plan is reviewed and ready, and nothing moves until a person sets the budget, so it is waiting on you.",
  "facts": [
    "The plan is called 'Add reporting helper'. It has 2 epics (large pieces of work) for the repository example/skills.",
    "It already passed the plan review. Nothing is built or split into stories until a person approves a budget.",
    "The estimate is $12.50 on average and $16.63 in a bad case (9 times in 10 it comes in under that), for about 4 stories and 8 build-and-review passes."
  ],
  "options": [
    {
      "name": "Approve with a cap",
      "what_it_means": "The plan is split into stories and the fleet builds them, stopping when spend reaches your cap.",
      "people": "You approve once now. You are asked again only if spend reaches the cap.",
      "time": "Roughly 8 build-and-review passes across 4 stories, starting right after you approve.",
      "cost": "The estimate is $12.50, up to about $16.63. Work pauses by itself if spend reaches the cap you set, and I ask you again.",
      "risk": "The estimate can be wrong; the cap is what limits the damage. I suggest a cap of $17.00, the bad-case figure.",
      "product": "The plan's epics start being built."
    },
    {
      "name": "Do not approve",
      "what_it_means": "The plan stays as it is and nothing is built.",
      "people": "The plan's pull request is closed with your reason. The author has to resubmit a changed plan before it comes back to you.",
      "time": "Nothing starts, so the plan is delayed until a new version is submitted.",
      "cost": "No spend.",
      "risk": "No new risk; the cost is the delay.",
      "product": "The plan's features do not get built for now."
    }
  ],
  "recommendation": {
    "option": "Approve with a cap",
    "because": "the plan already passed review, and the cap means the worst case is bounded and shown to you before anything is spent.",
    "wrong_if": "you think the estimate is too low or the plan is not worth that much, in which case set a lower cap or send it back."
  },
  "reply": [
    {
      "option": "Approve with a cap",
      "say": "tell your AI assistant you want 'Approve with a cap', and name the cap (I suggest $17.00)."
    },
    {
      "option": "Do not approve",
      "say": "tell your AI assistant you want 'Do not approve', and give your reason."
    }
  ],
  "next_steps": "If you approve, the plan is passed on to be broken into stories and building starts. If you reject, I close the plan's pull request with your reason and nothing is spent.",
  "refs": [],
  "technical": "Repository example/skills, plan id plan-report."
} as const;

export const PLAN_BUDGET_TEXT = "THE DECISION: Should the fleet start building this plan, within a spending cap you set?\n\nWHY NOW: The plan is reviewed and ready, and nothing moves until a person sets the budget, so it is waiting on you.\n\nKnown: The plan is called 'Add reporting helper'. It has 2 epics (large pieces of work) for the repository example/skills.\nKnown: It already passed the plan review. Nothing is built or split into stories until a person approves a budget.\nKnown: The estimate is $12.50 on average and $16.63 in a bad case (9 times in 10 it comes in under that), for about 4 stories and 8 build-and-review passes.\n\nYOUR OPTIONS\n* Approve with a cap (recommended): The plan is split into stories and the fleet builds them, stopping when spend reaches your cap.\n    People: You approve once now. You are asked again only if spend reaches the cap.\n    Time: Roughly 8 build-and-review passes across 4 stories, starting right after you approve.\n    Cost: The estimate is $12.50, up to about $16.63. Work pauses by itself if spend reaches the cap you set, and I ask you again.\n    Risk: The estimate can be wrong; the cap is what limits the damage. I suggest a cap of $17.00, the bad-case figure.\n    Product: The plan's epics start being built.\n* Do not approve: The plan stays as it is and nothing is built.\n    People: The plan's pull request is closed with your reason. The author has to resubmit a changed plan before it comes back to you.\n    Time: Nothing starts, so the plan is delayed until a new version is submitted.\n    Cost: No spend.\n    Risk: No new risk; the cost is the delay.\n    Product: The plan's features do not get built for now.\n\nMY RECOMMENDATION: Approve with a cap, because the plan already passed review, and the cap means the worst case is bounded and shown to you before anything is spent.\nThis would be wrong if: you think the estimate is too low or the plan is not worth that much, in which case set a lower cap or send it back.\n\nWHAT I NEED FROM YOU:\nTell your AI assistant which option you want, by its plain name (if you say no, give your reason). Your AI assistant records the decision for you.\n- To choose Approve with a cap: tell your AI assistant you want 'Approve with a cap', and name the cap (I suggest $17.00).\n- To choose Do not approve: tell your AI assistant you want 'Do not approve', and give your reason.\nWhat happens next: If you approve, the plan is passed on to be broken into stories and building starts. If you reject, I close the plan's pull request with your reason and nothing is spent.";

export const BUDGET_REAPPROVAL_BRIEF = {
  "title": "The plan 'Add reporting helper' is over its budget: raise the cap?",
  "decision": "Should the plan keep going with a higher spending cap, or stay paused?",
  "why_now": "Spend has reached $18.20, past the approved cap of $16.63. No new story starts on the plan until you decide.",
  "facts": [
    "The plan is called 'Add reporting helper'.",
    "The approved cap was $16.63 and $18.20 has been spent."
  ],
  "options": [
    {
      "name": "Raise the cap",
      "what_it_means": "You set a new, higher cap and new stories start again.",
      "people": "You choose the new cap now. You are asked again only if it is reached.",
      "time": "Work resumes right away.",
      "cost": "More than the $18.20 spent so far, up to the new cap you set.",
      "risk": "The overspend may mean the estimate was off, so the rest may cost more than expected too. The new cap limits it.",
      "product": "The rest of the plan keeps being built."
    },
    {
      "name": "Leave it paused",
      "what_it_means": "No new story starts. Work already in progress is not undone.",
      "people": "Nobody is asked for anything more.",
      "time": "The plan stops where it is until someone revisits it.",
      "cost": "No more than the $18.20 already spent.",
      "risk": "The plan may be left half done.",
      "product": "The features not yet built do not get built."
    }
  ],
  "recommendation": {
    "option": "Raise the cap",
    "because": "a half-built plan delivers little, and a new cap keeps the spend bounded.",
    "wrong_if": "the overspend came from rework or runaway loops rather than honest growth; then look at why before you add money."
  },
  "reply": [
    {
      "option": "Raise the cap",
      "say": "tell your AI assistant you want 'Raise the cap', and name the new cap."
    },
    {
      "option": "Leave it paused",
      "say": "tell your AI assistant you want 'Leave it paused'."
    }
  ],
  "next_steps": "If you raise the cap, the next ready story starts. If you leave it paused, nothing starts and the plan stays flagged as over budget.",
  "refs": []
} as const;

export const BUDGET_REAPPROVAL_TEXT = "THE DECISION: Should the plan keep going with a higher spending cap, or stay paused?\n\nWHY NOW: Spend has reached $18.20, past the approved cap of $16.63. No new story starts on the plan until you decide.\n\nKnown: The plan is called 'Add reporting helper'.\nKnown: The approved cap was $16.63 and $18.20 has been spent.\n\nYOUR OPTIONS\n* Raise the cap (recommended): You set a new, higher cap and new stories start again.\n    People: You choose the new cap now. You are asked again only if it is reached.\n    Time: Work resumes right away.\n    Cost: More than the $18.20 spent so far, up to the new cap you set.\n    Risk: The overspend may mean the estimate was off, so the rest may cost more than expected too. The new cap limits it.\n    Product: The rest of the plan keeps being built.\n* Leave it paused: No new story starts. Work already in progress is not undone.\n    People: Nobody is asked for anything more.\n    Time: The plan stops where it is until someone revisits it.\n    Cost: No more than the $18.20 already spent.\n    Risk: The plan may be left half done.\n    Product: The features not yet built do not get built.\n\nMY RECOMMENDATION: Raise the cap, because a half-built plan delivers little, and a new cap keeps the spend bounded.\nThis would be wrong if: the overspend came from rework or runaway loops rather than honest growth; then look at why before you add money.\n\nWHAT I NEED FROM YOU:\nTell your AI assistant which option you want, by its plain name (if you say no, give your reason). Your AI assistant records the decision for you.\n- To choose Raise the cap: tell your AI assistant you want 'Raise the cap', and name the new cap.\n- To choose Leave it paused: tell your AI assistant you want 'Leave it paused'.\nWhat happens next: If you raise the cap, the next ready story starts. If you leave it paused, nothing starts and the plan stays flagged as over budget.";

export const NEEDS_HUMAN_BRIEF = {
  "title": "Keep fixing, split or close the pull request 'Reporting helper'?",
  "decision": "Should this pull request keep being fixed, be split into smaller pieces, or be closed?",
  "why_now": "The reviewer has sent it back to the coder three times and it is still not clean. The fleet stops there, so it is waiting on a person.",
  "facts": [
    "The pull request is called 'Reporting helper' and is the one this comment is on.",
    "It stays open. No further automatic review or coder round starts on it until a person acts."
  ],
  "options": [
    {
      "name": "Keep fixing it",
      "what_it_means": "You say what should change and the work goes another round.",
      "people": "You write a line on what to change, or point at the reviewer's open findings.",
      "time": "One more build-and-review round.",
      "cost": "One more round of model spend.",
      "risk": "Three rounds did not fix it, so a fourth may not either unless the instruction changes.",
      "product": "The change lands if it works out."
    },
    {
      "name": "Split it",
      "what_it_means": "The work is broken into smaller pieces that are built one at a time.",
      "people": "The architect re-cuts the work into smaller stories; you may be asked to confirm them.",
      "time": "Slower to start, because the work has to be re-cut first.",
      "cost": "Some rework: part of what was built may be thrown away.",
      "risk": "Lower, because small pieces are easier to review.",
      "product": "The same result, in smaller steps."
    },
    {
      "name": "Close it",
      "what_it_means": "The pull request is closed and the work is dropped.",
      "people": "Nobody needs to do anything more.",
      "time": "Done now.",
      "cost": "The model spend already used is lost.",
      "risk": "The need behind it goes unmet.",
      "product": "This change does not ship."
    }
  ],
  "recommendation": {
    "option": "Split it",
    "because": "a change that three review rounds could not clean is usually too big or tangled for one pass.",
    "wrong_if": "the reviewer's open findings are small and clear, in which case keep fixing it with that instruction."
  },
  "reply": [
    {
      "option": "Keep fixing it",
      "say": "tell your AI assistant you want 'Keep fixing it', and say what should change."
    },
    {
      "option": "Split it",
      "say": "tell your AI assistant you want 'Split it'."
    },
    {
      "option": "Close it",
      "say": "tell your AI assistant you want 'Close it', and say why."
    }
  ],
  "next_steps": "Nothing more happens on it until you act. The automatic review and coder rounds stay stopped, and other work carries on.",
  "refs": []
} as const;

export const NEEDS_HUMAN_TEXT = "THE DECISION: Should this pull request keep being fixed, be split into smaller pieces, or be closed?\n\nWHY NOW: The reviewer has sent it back to the coder three times and it is still not clean. The fleet stops there, so it is waiting on a person.\n\nKnown: The pull request is called 'Reporting helper' and is the one this comment is on.\nKnown: It stays open. No further automatic review or coder round starts on it until a person acts.\n\nYOUR OPTIONS\n* Keep fixing it: You say what should change and the work goes another round.\n    People: You write a line on what to change, or point at the reviewer's open findings.\n    Time: One more build-and-review round.\n    Cost: One more round of model spend.\n    Risk: Three rounds did not fix it, so a fourth may not either unless the instruction changes.\n    Product: The change lands if it works out.\n* Split it (recommended): The work is broken into smaller pieces that are built one at a time.\n    People: The architect re-cuts the work into smaller stories; you may be asked to confirm them.\n    Time: Slower to start, because the work has to be re-cut first.\n    Cost: Some rework: part of what was built may be thrown away.\n    Risk: Lower, because small pieces are easier to review.\n    Product: The same result, in smaller steps.\n* Close it: The pull request is closed and the work is dropped.\n    People: Nobody needs to do anything more.\n    Time: Done now.\n    Cost: The model spend already used is lost.\n    Risk: The need behind it goes unmet.\n    Product: This change does not ship.\n\nMY RECOMMENDATION: Split it, because a change that three review rounds could not clean is usually too big or tangled for one pass.\nThis would be wrong if: the reviewer's open findings are small and clear, in which case keep fixing it with that instruction.\n\nWHAT I NEED FROM YOU:\nTell your AI assistant which option you want, by its plain name (if you say no, give your reason). Your AI assistant records the decision for you.\n- To choose Keep fixing it: tell your AI assistant you want 'Keep fixing it', and say what should change.\n- To choose Split it: tell your AI assistant you want 'Split it'.\n- To choose Close it: tell your AI assistant you want 'Close it', and say why.\nWhat happens next: Nothing more happens on it until you act. The automatic review and coder rounds stay stopped, and other work carries on.";

