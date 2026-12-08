## Review of a rework attempt (software-factory#352)

When the task of a pull request has an earlier `merge_changes_requested` event (not a merge conflict), the review input adds
`untrustedRework`: the findings of that earlier review (path, severity, explanation), its reviewed head and the diff from
that head to the current head. In such a review a finding is `blocking` only if (a) an earlier blocking finding is not
fixed, or (b) the change since the earlier reviewed head introduces the problem. Every other new problem is reported as a
`warning`; a warning that describes a concrete defect starts with `Folgeaufgabe:` and is listed under "Folgeaufgaben" in the
merge status comment (no issue is created automatically). The earlier findings are part of the review cache key. The diff since
the earlier head is only used when that head is an ancestor of the current head; after a rebase (diverging heads) it is
`null`. A diff with cut-off or missing patches carries `incomplete` (the affected files). In both cases the rework rule does
not apply: the reviewer reviews the whole pull request like a first review and still checks the earlier findings. The first
review of a pull request, without an earlier `merge_changes_requested`, is unchanged.
