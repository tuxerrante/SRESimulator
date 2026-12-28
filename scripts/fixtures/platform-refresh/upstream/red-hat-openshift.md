---
title: Invented OpenShift
auto:
  methods:
    - declare: red-hat-openshift
      releases:
        - {name: "7.7", releaseDate: 2020-01-01}

# Shape of the endoflife.date page, invented versions and dates.
releases:
  - releaseCycle: "9.0"
    releaseDate: 2029-11-03
    eoas: 2030-11-30
    eol: 2031-11-30
    latest: "9.0.6"

  - releaseCycle: "8.2"
    releaseDate: 2029-06-09
    eol: 2030-12-31 # maintenance
    eoes: 2031-06-30
    latest: "8.2.7"

  - releaseCycle: "8.1"
    releaseDate: 2029-02-03
    eol: 2030-08-03
    latest: "8.1.11"

  - releaseCycle: "8.0"
    releaseDate: 2028-06-03
    eol: 2029-06-03
    eoes: 2030-12-03
    latest: "8.0.20"

---

releases: prose after the front matter is ignored.
